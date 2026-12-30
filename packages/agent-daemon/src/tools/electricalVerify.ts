/**
 * Deterministic Board-Level Worst-Case-Corner Electrical Verifier (Wave-4 V4.0).
 *
 * Grounded in:
 * - Wave-4 Stream 2 (`AnalogCoder-Pro` 2508.02518 + `SPICEPilot` 2410.20553 + deterministic circuit solver cross-checks)
 * - Wave-4B Stream 1 (`ST AN2867 Rev 25` Pierce crystal oscillator + `TI SLVA680` ESD stub overshoot)
 * - Wave-4B Stream 2 (`TI SLAA571A` SAR-ADC charge-bucket settling + `TI SLVA477C` Buck Body Eq.1 / ILIM / Cout overshoot)
 * - Wave-4D (`TI SLVA462` + `ST AN5036` thermal budget / heatsink / Psi_JT + `TI SLVA670A` inrush slew + `TI SLVA139` PMOS reverse-polarity)
 *
 * Core Contract:
 * 1. Nominal-only checks NEVER sign off a worst-case corner verdict: missing min/max bounds
 *    explicitly return `UNKNOWN` with structured `missingEvidence`, never fabricated `PASS`.
 * 2. Zero external runtime or encrypted vendor SPICE models required; pure deterministic
 *    closed-form / worst-case-corner interval math with explicit `scopeLimitations`.
 */

import {
  MNA_SCOPE_LIMITATIONS,
  runMnaSimRust,
  type MnaSimRequestInput,
  type MnaSimResultOutput,
} from '../pcb/rustCoreBridge.js';

export type ElectricalVerdict = 'PASS' | 'FAIL' | 'UNKNOWN' | 'NA' | 'WAIVED';

export interface MinMaxInterval {
  min: number;
  nom?: number;
  max: number;
}

export interface ElectricalAssertion {
  id: string;
  metric: string;
  unit: string;
  verdict: ElectricalVerdict;
  nominalValue?: number;
  worstValue?: number;
  limit?: number;
  margin?: number;
  cornerDescription?: string;
  missingEvidence?: string[];
  detail: string;
}

export interface ElectricalTemplateReport {
  template: string;
  target: string;
  tier?: 'TIER1_ANALYTICAL' | 'TIER2_MNA';
  verdict: ElectricalVerdict;
  assertions: ElectricalAssertion[];
  missingEvidence: string[];
  validationErrors?: string[];
  expectedSchema?: string;
  scopeLimitations: string[];
}

function isMissingValue(v: unknown): boolean {
  return v === undefined || v === null;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isFinitePositive(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isValidInterval(iv: MinMaxInterval | undefined, requirePositive = true): iv is MinMaxInterval {
  if (!iv || typeof iv !== 'object' || typeof iv.min !== 'number' || typeof iv.max !== 'number') return false;
  if (!Number.isFinite(iv.min) || !Number.isFinite(iv.max) || iv.min > iv.max) return false;
  if (iv.nom !== undefined && (typeof iv.nom !== 'number' || !Number.isFinite(iv.nom))) return false;
  if (requirePositive && iv.min <= 0) return false;
  if (!requirePositive && iv.min < 0) return false;
  return true;
}

function isValidSignedInterval(iv: MinMaxInterval | undefined): iv is MinMaxInterval {
  if (!iv || typeof iv !== 'object' || typeof iv.min !== 'number' || typeof iv.max !== 'number') return false;
  if (!Number.isFinite(iv.min) || !Number.isFinite(iv.max) || iv.min > iv.max) return false;
  if (iv.nom !== undefined && (typeof iv.nom !== 'number' || !Number.isFinite(iv.nom))) return false;
  return true;
}

/** Cap for echoed payloads so a rejected value can never flood the report. */
const MAX_ECHOED_VALUE_CHARS = 120;

function truncateForMessage(text: string): string {
  return text.length > MAX_ECHOED_VALUE_CHARS ? `${text.slice(0, MAX_ECHOED_VALUE_CHARS)}…` : text;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** Type-tagged echo of a rejected value, e.g. `array ["0.255","1.02"]` / `string "1.50"`. */
function describeReceivedValue(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return `array ${truncateForMessage(safeJson(v))}`;
  const t = typeof v;
  if (t === 'string') return `string ${truncateForMessage(safeJson(v))}`;
  if (t === 'number' || t === 'boolean') return `${t} ${String(v)}`;
  if (t === 'object') return `object ${truncateForMessage(safeJson(v))}`;
  return t;
}

/** Shape hint appended to scalar-field errors: models keep passing [min,max] arrays or quoted numbers. */
const SCALAR_SHAPE_HINT =
  'pass ONE bare JSON number here (no quotes, no [min, max] array; only interval fields use {min, nom?, max})';

/**
 * Explain exactly why an interval was rejected, so the caller can fix the shape in one retry
 * instead of guessing. Returns a reason string; the accept/reject decision stays in isValidInterval.
 */
function explainIntervalIssue(iv: unknown, requirePositive: boolean | null): string {
  if (!iv || typeof iv !== 'object' || Array.isArray(iv)) {
    return 'expected an interval object {min, nom?, max} with numeric bounds (do not pass a [min, max] array)';
  }
  const o = iv as { min?: unknown; nom?: unknown; max?: unknown };
  if (typeof o.min !== 'number' || typeof o.max !== 'number') {
    return 'expected {min, nom?, max} where min and max are bare JSON numbers (no quotes; do not pass a [min, max] array)';
  }
  if (!Number.isFinite(o.min) || !Number.isFinite(o.max)) return 'min and max must be finite numbers';
  if (o.min > o.max) return `min (${o.min}) must be <= max (${o.max})`;
  if (o.nom !== undefined && (typeof o.nom !== 'number' || !Number.isFinite(o.nom))) {
    return 'nom must be a bare finite JSON number when provided';
  }
  if (requirePositive === true && o.min <= 0) return `positive interval required, got min=${o.min}`;
  if (requirePositive === false && o.min < 0) return `non-negative interval required, got min=${o.min}`;
  return 'invalid interval';
}

function checkRequiredNumber(
  v: unknown,
  field: string,
  constraint: 'positive' | 'nonneg' | 'finite',
  missing: string[],
  invalid: string[],
): v is number {
  if (isMissingValue(v)) {
    missing.push(field);
    return false;
  }
  const ok =
    constraint === 'positive'
      ? isFinitePositive(v)
      : constraint === 'nonneg'
        ? isFiniteNonNeg(v)
        : isFiniteNumber(v);
  if (!ok) {
    invalid.push(
      `${field}: expected a finite number ${constraint === 'positive' ? '> 0' : constraint === 'nonneg' ? '>= 0' : ''}, got ${describeReceivedValue(v)} — ${SCALAR_SHAPE_HINT}`,
    );
    return false;
  }
  return true;
}

function checkOptionalNumber(
  v: unknown,
  field: string,
  constraint: 'positive' | 'nonneg' | 'finite' | 'unit_open_closed',
  invalid: string[],
): boolean {
  if (isMissingValue(v)) return true;
  const ok =
    constraint === 'positive'
      ? isFinitePositive(v)
      : constraint === 'nonneg'
        ? isFiniteNonNeg(v)
        : constraint === 'unit_open_closed'
          ? isFinitePositive(v) && v <= 1
          : isFiniteNumber(v);
  if (!ok) {
    invalid.push(
      `${field}: expected a finite number ${constraint === 'unit_open_closed' ? 'in (0, 1] ' : constraint === 'positive' ? '> 0 ' : constraint === 'nonneg' ? '>= 0 ' : ''}when provided, got ${describeReceivedValue(v)} — omit the field instead of passing a placeholder; ${SCALAR_SHAPE_HINT}`,
    );
    return false;
  }
  return true;
}

function checkRequiredInterval(
  iv: MinMaxInterval | undefined,
  field: string,
  requirePositive: boolean,
  missing: string[],
  invalid: string[],
): iv is MinMaxInterval {
  if (isMissingValue(iv)) {
    missing.push(field);
    return false;
  }
  if (!isValidInterval(iv, requirePositive)) {
    invalid.push(`${field}: ${explainIntervalIssue(iv, requirePositive)}; got ${describeReceivedValue(iv)}`);
    return false;
  }
  return true;
}

function checkOptionalInterval(
  iv: MinMaxInterval | undefined,
  field: string,
  mode: 'positive' | 'nonneg' | 'signed',
  invalid: string[],
): boolean {
  if (isMissingValue(iv)) return true;
  const ok =
    mode === 'signed'
      ? isValidSignedInterval(iv)
      : isValidInterval(iv, mode === 'positive');
  if (!ok) {
    invalid.push(
      `${field}: ${explainIntervalIssue(iv, mode === 'signed' ? null : mode === 'positive')} (optional field: omit it when unknown); got ${describeReceivedValue(iv)}`,
    );
    return false;
  }
  return true;
}

function buildInputIssueReport(params: {
  template: string;
  target: string;
  assertionId: string;
  metric: string;
  unit: string;
  missing: string[];
  invalid: string[];
  detail: string;
  scopeLimitations: string[];
}): ElectricalTemplateReport {
  const verdict: ElectricalVerdict = params.invalid.length > 0 ? 'FAIL' : 'UNKNOWN';
  return {
    template: params.template,
    target: params.target ?? '',
    verdict,
    assertions: [
      {
        id: params.assertionId,
        metric: params.metric,
        unit: params.unit,
        verdict,
        ...(params.missing.length > 0 ? { missingEvidence: Array.from(new Set(params.missing)) } : {}),
        detail:
          params.invalid.length > 0
            ? `${params.detail} Invalid fields: ${params.invalid.join('; ')}`
            : params.detail,
      },
    ],
    missingEvidence: Array.from(new Set(params.missing)),
    ...(params.invalid.length > 0 ? { validationErrors: params.invalid } : {}),
    scopeLimitations: params.scopeLimitations,
  };
}

function nomOf(iv: MinMaxInterval): number {
  return typeof iv.nom === 'number' && Number.isFinite(iv.nom) ? iv.nom : 0.5 * (iv.min + iv.max);
}

function aggregateVerdict(assertions: ElectricalAssertion[]): ElectricalVerdict {
  if (assertions.length === 0) return 'UNKNOWN';
  if (assertions.some((a) => a.verdict === 'FAIL')) return 'FAIL';
  if (assertions.some((a) => a.verdict === 'UNKNOWN')) return 'UNKNOWN';
  if (assertions.every((a) => a.verdict === 'NA')) return 'NA';
  return 'PASS';
}

// ============================================================================
// 1. i2c_pullup/1 — Worst-case rise time (0.8473*Req*Cb) & sink current IOL
// ============================================================================
export interface I2cPullupInput {
  net: string;
  vpuV: MinMaxInterval;
  /** All populated parallel pull-up resistors on this bus segment (Ohm). */
  pullupResistorsOhm: MinMaxInterval[];
  /** Total bus capacitance including traces, pins, connectors (pF). */
  busCapacitancePf?: MinMaxInterval;
  /** Max allowed 30%->70% rise time (ns), e.g., 1000 (Std), 300 (Fast), 120 (Fast+). */
  maxRiseTimeNs: number;
  /** Guaranteed low-level output voltage max (V), typically 0.4 V. */
  volMaxV: number;
  /** Weakest device guaranteed sink current at volMaxV (mA), e.g., 3.0 mA. */
  iolGuaranteedMa?: number;
}

export function verifyI2cPullup(input: I2cPullupInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const kRise = Math.log(7 / 3); // 0.8472978603872037 exact 30%->70% passive RC factor
  const scopeLimitations = [
    'Passive RC model assumes single pull-up rail and no active rise-time accelerators or bus buffers.',
    'Series protection resistors and device pin leakage must be modeled separately if non-negligible.',
  ];

  checkRequiredInterval(input.vpuV, 'vpuV(min,max)', true, missing, invalid);
  if (isMissingValue(input.pullupResistorsOhm)) {
    missing.push('pullupResistorsOhm(>=1)');
  } else if (!Array.isArray(input.pullupResistorsOhm) || input.pullupResistorsOhm.length === 0) {
    invalid.push('pullupResistorsOhm: must be a non-empty array of positive intervals');
  } else if (input.pullupResistorsOhm.some((r) => !isValidInterval(r))) {
    invalid.push('pullupResistorsOhm: contains invalid or non-positive resistor interval');
  }
  checkOptionalInterval(input.busCapacitancePf, 'busCapacitancePf', 'positive', invalid);
  checkOptionalNumber(input.maxRiseTimeNs, 'maxRiseTimeNs', 'positive', invalid);
  checkOptionalNumber(input.volMaxV, 'volMaxV', 'nonneg', invalid);
  checkOptionalNumber(input.iolGuaranteedMa, 'iolGuaranteedMa', 'positive', invalid);

  if (invalid.length > 0) {
    return buildInputIssueReport({
      template: 'i2c_pullup/1',
      target: input.net,
      assertionId: 'i2c.params',
      metric: 'params',
      unit: '',
      missing,
      invalid,
      detail: 'Invalid I2C pull-up parameters.',
      scopeLimitations,
    });
  }

  let reqMin = NaN;
  let reqNom = NaN;
  let reqMax = NaN;
  if (missing.length === 0) {
    reqMin = 1 / input.pullupResistorsOhm.reduce((s, r) => s + 1 / r.min, 0);
    reqNom = 1 / input.pullupResistorsOhm.reduce((s, r) => s + 1 / nomOf(r), 0);
    reqMax = 1 / input.pullupResistorsOhm.reduce((s, r) => s + 1 / r.max, 0);
  }

  // Rise time slow corner
  if (!isValidInterval(input.busCapacitancePf) || !isFinitePositive(input.maxRiseTimeNs) || !Number.isFinite(reqMax)) {
    const miss = [];
    if (!isValidInterval(input.busCapacitancePf)) miss.push('busCapacitancePf(min,max)');
    if (!isFinitePositive(input.maxRiseTimeNs)) miss.push('maxRiseTimeNs');
    missing.push(...miss);
    assertions.push({
      id: 'i2c.rise_time_slow_corner',
      metric: 'tr_30_70_max',
      unit: 'ns',
      verdict: 'UNKNOWN',
      missingEvidence: miss,
      detail: 'Cannot certify worst-case I2C rise time without bus capacitance interval and maxRiseTimeNs.',
    });
  } else {
    // Ohm * pF = 1e-12 s = 1e-3 ns
    const trNomNs = kRise * reqNom * nomOf(input.busCapacitancePf) * 1e-3;
    const trSlowNs = kRise * reqMax * input.busCapacitancePf.max * 1e-3;
    const marginNs = input.maxRiseTimeNs - trSlowNs;
    assertions.push({
      id: 'i2c.rise_time_slow_corner',
      metric: 'tr_30_70_max',
      unit: 'ns',
      verdict: marginNs >= 0 ? 'PASS' : 'FAIL',
      nominalValue: Number(trNomNs.toFixed(3)),
      worstValue: Number(trSlowNs.toFixed(3)),
      limit: input.maxRiseTimeNs,
      margin: Number(marginNs.toFixed(3)),
      cornerDescription: `Req_max=${reqMax.toFixed(1)}Ω, Cb_max=${input.busCapacitancePf.max}pF`,
      detail:
        marginNs >= 0
          ? `Slow-corner tr=${trSlowNs.toFixed(3)}ns <= ${input.maxRiseTimeNs}ns (nom=${trNomNs.toFixed(3)}ns).`
          : `Slow-corner tr=${trSlowNs.toFixed(3)}ns EXCEEDS ${input.maxRiseTimeNs}ns by ${(-marginNs).toFixed(3)}ns (even if nom=${trNomNs.toFixed(3)}ns passes!).`,
    });
  }

  // Sink current fast corner
  if (!isFinitePositive(input.iolGuaranteedMa) || !isFiniteNonNeg(input.volMaxV) || !Number.isFinite(reqMin) || !isValidInterval(input.vpuV)) {
    const miss = [];
    if (!isFinitePositive(input.iolGuaranteedMa)) miss.push('iolGuaranteedMa');
    missing.push(...miss);
    assertions.push({
      id: 'i2c.sink_current_fast_corner',
      metric: 'iol_max',
      unit: 'mA',
      verdict: 'UNKNOWN',
      missingEvidence: miss,
      detail: 'Missing guaranteed weakest-driver IOL specification.',
    });
  } else {
    const iolMaxMa = ((input.vpuV.max - input.volMaxV) / reqMin) * 1e3;
    const iolNomMa = ((nomOf(input.vpuV) - input.volMaxV) / reqNom) * 1e3;
    const marginMa = input.iolGuaranteedMa - iolMaxMa;
    assertions.push({
      id: 'i2c.sink_current_fast_corner',
      metric: 'iol_max',
      unit: 'mA',
      verdict: marginMa >= 0 ? 'PASS' : 'FAIL',
      nominalValue: Number(iolNomMa.toFixed(3)),
      worstValue: Number(iolMaxMa.toFixed(3)),
      limit: input.iolGuaranteedMa,
      margin: Number(marginMa.toFixed(3)),
      cornerDescription: `Vpu_max=${input.vpuV.max}V, VOL_max=${input.volMaxV}V, Req_min=${reqMin.toFixed(1)}Ω`,
      detail:
        marginMa >= 0
          ? `Fast-corner sink ${iolMaxMa.toFixed(3)}mA <= guaranteed ${input.iolGuaranteedMa}mA.`
          : `Fast-corner sink ${iolMaxMa.toFixed(3)}mA EXCEEDS weakest driver IOL=${input.iolGuaranteedMa}mA.`,
    });
  }

  return {
    template: 'i2c_pullup/1',
    target: input.net,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations: [
      'Passive RC model assumes single pull-up rail and no active rise-time accelerators or bus buffers.',
      'Series protection resistors and device pin leakage must be modeled separately if non-negligible.',
    ],
  };
}

// ============================================================================
// 2. lc_filter/1 — True loaded -3 dB half-power frequency (NOT naive f0!)
// ============================================================================
export interface LcFilterInput {
  target: string;
  inductanceH: number;
  capacitanceF: number;
  loadResistanceOhm?: number;
  targetCutoffHz?: MinMaxInterval;
  maxPeakingDb?: number;
}

export function verifyLcFilter(input: LcFilterInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = ['Lossless series-L, shunt-C||RL model; ignores inductor DCR, cap ESR, and source impedance.'];

  checkRequiredNumber(input.inductanceH, 'inductanceH', 'positive', missing, invalid);
  checkRequiredNumber(input.capacitanceF, 'capacitanceF', 'positive', missing, invalid);
  checkRequiredNumber(input.loadResistanceOhm, 'loadResistanceOhm', 'positive', missing, invalid);
  checkOptionalInterval(input.targetCutoffHz, 'targetCutoffHz', 'positive', invalid);
  checkOptionalNumber(input.maxPeakingDb, 'maxPeakingDb', 'nonneg', invalid);

  if (invalid.length > 0 || missing.length > 0) {
    return buildInputIssueReport({
      template: 'lc_filter/1',
      target: input.target,
      assertionId: 'lc.loaded_cutoff_hz',
      metric: 'f_3db_hz',
      unit: 'Hz',
      missing,
      invalid,
      detail: 'Cannot certify loaded LC -3dB cutoff without positive finite L, C, and loadResistanceOhm (never substitute f0).',
      scopeLimitations,
    });
  }

  const L = input.inductanceH;
  const C = input.capacitanceF;
  const RL = input.loadResistanceOhm!;
  const f0 = 1 / (2 * Math.PI * Math.sqrt(L * C));
  const Q = RL * Math.sqrt(C / L);
  // Solve (1 - x)^2 + x / Q^2 = 2, where x = (f / f0)^2 > 0
  // x^2 + (1/Q^2 - 2) x - 1 = 0
  const b = 1 / (Q * Q) - 2;
  const xHalf = (-b + Math.sqrt(b * b + 4)) / 2;
  const f3db = f0 * Math.sqrt(xHalf);

  // Resonant peak exists when Q > 1/sqrt(2)
  let peakingDb = 0;
  if (Q > Math.SQRT1_2) {
    const denomMin = (1 / Q) * Math.sqrt(1 - 1 / (4 * Q * Q));
    peakingDb = 20 * Math.log10(1 / denomMin);
  }

  if (!Number.isFinite(f0) || !Number.isFinite(Q) || !Number.isFinite(f3db) || !Number.isFinite(peakingDb)) {
    return {
      template: 'lc_filter/1',
      target: input.target,
      verdict: 'UNKNOWN',
      assertions: [{
        id: 'lc.loaded_cutoff_hz',
        metric: 'f_3db_hz',
        unit: 'Hz',
        verdict: 'UNKNOWN',
        detail: 'Non-finite derived LC filter frequency or peaking; halted evaluation.',
      }],
      missingEvidence: ['finite_lc_response'],
      scopeLimitations,
    };
  }

  const hasTargetCutoff = isValidInterval(input.targetCutoffHz);
  const hasMaxPeaking = isFiniteNonNeg(input.maxPeakingDb);

  if (hasTargetCutoff) {
    const ok = f3db >= input.targetCutoffHz!.min && f3db <= input.targetCutoffHz!.max;
    const margin = Math.min(f3db - input.targetCutoffHz!.min, input.targetCutoffHz!.max - f3db);
    assertions.push({
      id: 'lc.loaded_cutoff_hz',
      metric: 'f_3db_hz',
      unit: 'Hz',
      verdict: ok ? 'PASS' : 'FAIL',
      nominalValue: Number(f3db.toFixed(2)),
      worstValue: Number(f3db.toFixed(2)),
      margin: Number(margin.toFixed(2)),
      detail: `Loaded f_-3dB=${f3db.toFixed(2)}Hz (f0=${f0.toFixed(2)}Hz, Q=${Q.toFixed(4)}, delta=${(f0 - f3db).toFixed(2)}Hz).`,
    });
  } else if (!hasMaxPeaking) {
    // P0-07: Measurement-only calculation without design targets NEVER returns PASS!
    missing.push('targetCutoffHz or maxPeakingDb');
    assertions.push({
      id: 'lc.loaded_cutoff_hz',
      metric: 'f_3db_hz',
      unit: 'Hz',
      verdict: 'UNKNOWN',
      nominalValue: Number(f3db.toFixed(2)),
      worstValue: Number(f3db.toFixed(2)),
      missingEvidence: ['targetCutoffHz or maxPeakingDb'],
      detail: `Measured loaded f_-3dB=${f3db.toFixed(2)}Hz (f0=${f0.toFixed(2)}Hz, Q=${Q.toFixed(4)}), but no design target spec supplied (MEASURED_ONLY -> UNKNOWN).`,
    });
  }

  if (hasMaxPeaking) {
    const marginDb = input.maxPeakingDb! - peakingDb;
    assertions.push({
      id: 'lc.resonance_peaking_db',
      metric: 'peaking_db',
      unit: 'dB',
      verdict: marginDb >= 0 ? 'PASS' : 'FAIL',
      nominalValue: Number(peakingDb.toFixed(3)),
      worstValue: Number(peakingDb.toFixed(3)),
      limit: input.maxPeakingDb,
      margin: Number(marginDb.toFixed(3)),
      detail: `Peaking=${peakingDb.toFixed(3)}dB at Q=${Q.toFixed(4)} (limit <= ${input.maxPeakingDb}dB).`,
    });
  }

  return {
    template: 'lc_filter/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations: [
      'Ideal source & lossless L/C with resistive RL; verify MLCC DC bias derating and inductor DCR/saturation separately.',
    ],
  };
}

// ============================================================================
// 3. rc_filter/1 — Loaded single-pole RC low-pass with source/load & DC-bias Ceff
// ============================================================================
export interface RcFilterInput {
  target: string;
  resistorOhm: MinMaxInterval;
  effectiveCapF: MinMaxInterval;
  sourceResistanceOhm?: MinMaxInterval;
  loadResistanceOhm?: MinMaxInterval;
  targetCutoffHz: MinMaxInterval;
}

export function verifyRcFilter(input: RcFilterInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const scopeLimitations = ['Single-pole passive low-pass; requires DC-bias derated effectiveCapF.'];
  checkRequiredInterval(input.resistorOhm, 'resistorOhm', true, missing, invalid);
  checkRequiredInterval(input.effectiveCapF, 'effectiveCapF', true, missing, invalid);
  checkRequiredInterval(input.targetCutoffHz, 'targetCutoffHz', true, missing, invalid);
  checkOptionalInterval(input.sourceResistanceOhm, 'sourceResistanceOhm', 'nonneg', invalid);
  checkOptionalInterval(input.loadResistanceOhm, 'loadResistanceOhm', 'positive', invalid);
  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'rc_filter/1',
      target: input.target,
      assertionId: 'rc.cutoff_hz',
      metric: 'fc_hz',
      unit: 'Hz',
      missing,
      invalid,
      detail: 'Missing or invalid RC parameters.',
      scopeLimitations,
    });
  }
  const rsMin = input.sourceResistanceOhm ? input.sourceResistanceOhm.min : 0;
  const rsMax = input.sourceResistanceOhm ? input.sourceResistanceOhm.max : 0;
  const rsNom = input.sourceResistanceOhm ? nomOf(input.sourceResistanceOhm) : 0;
  const req = (rSer: number, rLoad?: number) => (rLoad && Number.isFinite(rLoad) ? (rSer * rLoad) / (rSer + rLoad) : rSer);

  const rTotMin = req(rsMin + input.resistorOhm.min, input.loadResistanceOhm?.min);
  const rTotMax = req(rsMax + input.resistorOhm.max, input.loadResistanceOhm?.max);
  const rTotNom = req(rsNom + nomOf(input.resistorOhm), input.loadResistanceOhm ? nomOf(input.loadResistanceOhm) : undefined);

  const fcMin = 1 / (2 * Math.PI * rTotMax * input.effectiveCapF.max);
  const fcMax = 1 / (2 * Math.PI * rTotMin * input.effectiveCapF.min);
  const fcNom = 1 / (2 * Math.PI * rTotNom * nomOf(input.effectiveCapF));
  const ok = fcMin >= input.targetCutoffHz.min && fcMax <= input.targetCutoffHz.max;
  const margin = Math.min(fcMin - input.targetCutoffHz.min, input.targetCutoffHz.max - fcMax);

  return {
    template: 'rc_filter/1',
    target: input.target,
    verdict: ok ? 'PASS' : 'FAIL',
    assertions: [
      {
        id: 'rc.cutoff_hz',
        metric: 'fc_hz',
        unit: 'Hz',
        verdict: ok ? 'PASS' : 'FAIL',
        nominalValue: Number(fcNom.toFixed(2)),
        worstValue: Number((Math.abs(fcMin - input.targetCutoffHz.min) < Math.abs(input.targetCutoffHz.max - fcMax) ? fcMin : fcMax).toFixed(2)),
        margin: Number(margin.toFixed(2)),
        cornerDescription: `fc_interval=[${fcMin.toFixed(2)}, ${fcMax.toFixed(2)}]Hz`,
        detail: `Loaded RC cutoff corner band [${fcMin.toFixed(2)}, ${fcMax.toFixed(2)}]Hz vs target [${input.targetCutoffHz.min}, ${input.targetCutoffHz.max}]Hz.`,
      },
    ],
    missingEvidence: [],
    scopeLimitations: ['Single-pole linear RC; active loads or nonlinear capacitor bias require full AC/transient simulation.'],
  };
}

// ============================================================================
// 4. ldo_fb/1 — Adjustable LDO divider + IFB error + dropout + thermal power
// ============================================================================
export interface LdoFbInput {
  target: string;
  vrefV: MinMaxInterval;
  rTopOhm: MinMaxInterval;
  rBotOhm: MinMaxInterval;
  /** FB pin leakage current INTO IC (A), can span negative to positive. */
  ifbA?: MinMaxInterval;
  vinV: MinMaxInterval;
  vdropMaxV?: number;
  ioutMaxA?: number;
  igndMaxA?: number;
  targetVoutV: MinMaxInterval;
  maxPowerW?: number;
}

export function verifyLdoFeedback(input: LdoFbInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = ['Static DC setpoint/dropout/power screen; does not verify Cout/ESR loop stability or transient start-up.'];
  checkRequiredInterval(input.vrefV, 'vrefV', true, missing, invalid);
  checkRequiredInterval(input.rTopOhm, 'rTopOhm', true, missing, invalid);
  checkRequiredInterval(input.rBotOhm, 'rBotOhm', true, missing, invalid);
  checkRequiredInterval(input.vinV, 'vinV', true, missing, invalid);
  checkRequiredInterval(input.targetVoutV, 'targetVoutV', true, missing, invalid);
  checkOptionalInterval(input.ifbA, 'ifbA', 'signed', invalid);
  checkOptionalNumber(input.vdropMaxV, 'vdropMaxV', 'nonneg', invalid);
  checkOptionalNumber(input.ioutMaxA, 'ioutMaxA', 'nonneg', invalid);
  checkOptionalNumber(input.igndMaxA, 'igndMaxA', 'nonneg', invalid);
  checkOptionalNumber(input.maxPowerW, 'maxPowerW', 'positive', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'ldo_fb/1',
      target: input.target,
      assertionId: 'ldo.vset',
      metric: 'vset_v',
      unit: 'V',
      missing,
      invalid,
      detail: 'Missing or invalid LDO divider bounds.',
      scopeLimitations,
    });
  }

  const ifbMin = input.ifbA ? input.ifbA.min : 0;
  const ifbMax = input.ifbA ? input.ifbA.max : 0;
  const ifbNom = input.ifbA ? nomOf(input.ifbA) : 0;

  const vsetMin = input.vrefV.min * (1 + input.rTopOhm.min / input.rBotOhm.max) + (ifbMin < 0 ? ifbMin * input.rTopOhm.max : ifbMin * input.rTopOhm.min);
  const vsetMax = input.vrefV.max * (1 + input.rTopOhm.max / input.rBotOhm.min) + (ifbMax > 0 ? ifbMax * input.rTopOhm.max : ifbMax * input.rTopOhm.min);
  const vsetNom = nomOf(input.vrefV) * (1 + nomOf(input.rTopOhm) / nomOf(input.rBotOhm)) + ifbNom * nomOf(input.rTopOhm);

  const vsetOk = vsetMin >= input.targetVoutV.min && vsetMax <= input.targetVoutV.max;
  const vsetMargin = Math.min(vsetMin - input.targetVoutV.min, input.targetVoutV.max - vsetMax);
  assertions.push({
    id: 'ldo.vset_corners',
    metric: 'vset_v',
    unit: 'V',
    verdict: vsetOk ? 'PASS' : 'FAIL',
    nominalValue: Number(vsetNom.toFixed(4)),
    worstValue: Number((vsetMax - input.targetVoutV.max > input.targetVoutV.min - vsetMin ? vsetMax : vsetMin).toFixed(4)),
    margin: Number(vsetMargin.toFixed(4)),
    cornerDescription: `Vset=[${vsetMin.toFixed(4)}, ${vsetMax.toFixed(4)}]V`,
    detail: `LDO setpoint band [${vsetMin.toFixed(4)}, ${vsetMax.toFixed(4)}]V vs target [${input.targetVoutV.min}, ${input.targetVoutV.max}]V.`,
  });

  if (isFiniteNonNeg(input.vdropMaxV)) {
    const headroom = input.vinV.min - vsetMax - input.vdropMaxV;
    assertions.push({
      id: 'ldo.dropout_headroom',
      metric: 'headroom_v',
      unit: 'V',
      verdict: headroom >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(headroom.toFixed(4)),
      limit: 0,
      margin: Number(headroom.toFixed(4)),
      detail: `Vin_min(${input.vinV.min}V) - Vset_max(${vsetMax.toFixed(4)}V) - Vdrop_max(${input.vdropMaxV}V) = ${headroom.toFixed(4)}V.`,
    });
  } else {
    missing.push('vdropMaxV');
    assertions.push({ id: 'ldo.dropout_headroom', metric: 'headroom_v', unit: 'V', verdict: 'UNKNOWN', missingEvidence: ['vdropMaxV'], detail: 'Missing guaranteed worst-case Vdrop.' });
  }

  if (isFiniteNonNeg(input.ioutMaxA) && isFinitePositive(input.maxPowerW)) {
    const iDiv = vsetMin / (input.rTopOhm.min + input.rBotOhm.min);
    const pdMax = (input.vinV.max - vsetMin) * (input.ioutMaxA + iDiv) + input.vinV.max * (input.igndMaxA ?? 0);
    const pMargin = input.maxPowerW - pdMax;
    assertions.push({
      id: 'ldo.thermal_dissipation',
      metric: 'pd_max_w',
      unit: 'W',
      verdict: pMargin >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(pdMax.toFixed(4)),
      limit: input.maxPowerW,
      margin: Number(pMargin.toFixed(4)),
      detail: `Worst-case Pd=${pdMax.toFixed(4)}W vs budget ${input.maxPowerW}W.`,
    });
  }

  return {
    template: 'ldo_fb/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations: ['Does not verify Cout/ESR phase margin, PSRR, or junction temperature rise (depends on PCB thermal theta_JA).'],
  };
}

// ============================================================================
// 5. buck_fb/1 — Adjustable Buck Vset + CCM ripple/Ipk + Inductor Isat margin
// ============================================================================
export interface BuckFbInput {
  target: string;
  vrefV: MinMaxInterval;
  rTopOhm: MinMaxInterval;
  rBotOhm: MinMaxInterval;
  vinV: MinMaxInterval;
  inductanceH: MinMaxInterval;
  fswHz: MinMaxInterval;
  ioutMaxA: number;
  inductorIsatA?: number;
  minIsatRatio?: number;
  targetVoutV: MinMaxInterval;
  /** TI SLVA477C Body p.2 Eq.(1) efficiency estimate (0 < eta <= 1). Defaults to 1.0 when omitted. */
  efficiencyEta?: number;
  /** Maximum allowed converter duty cycle D_max (0 < D_max <= 1). Defaults to 1.0 when omitted. */
  maxDutyCycle?: number;
  /** Guaranteed minimum IC peak switch current limit ILIM,min (A), TI SLVA477C p.3 Eq.(3). */
  ilimMinA?: number;
  /** DC-bias & temperature derated effective output capacitance C_eff (F), TI SLVA477C p.5 Eqs.(12)/(14). */
  coutEffectiveF?: MinMaxInterval;
  /** Worst-case output capacitor ESR (Ohm), TI SLVA477C p.5 Eq.(13). */
  esrMaxOhm?: number;
  /** Max allowed conservative steady-state output ripple budget ΔV_C + ΔV_ESR (Vpp). */
  maxRippleVpp?: number;
  /** Load-dump step ΔI_out (A) and allowed overshoot V_OS (V), TI SLVA477C p.5 Eq.(14). */
  loadDumpDeltaIA?: number;
  maxLoadDumpOvershootV?: number;
}

export function verifyBuckPowerStage(input: BuckFbInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = [
    'TI SLVA477C CCM analytical screen; ignores DCM/PFM, loop compensation, switching losses, and dynamic RMS ratings.',
  ];

  checkRequiredInterval(input.vrefV, 'vrefV', true, missing, invalid);
  checkRequiredInterval(input.rTopOhm, 'rTopOhm', true, missing, invalid);
  checkRequiredInterval(input.rBotOhm, 'rBotOhm', true, missing, invalid);
  checkRequiredInterval(input.vinV, 'vinV', true, missing, invalid);
  checkRequiredInterval(input.inductanceH, 'inductanceH', true, missing, invalid);
  checkRequiredInterval(input.fswHz, 'fswHz', true, missing, invalid);
  checkRequiredInterval(input.targetVoutV, 'targetVoutV', true, missing, invalid);
  checkRequiredNumber(input.ioutMaxA, 'ioutMaxA', 'positive', missing, invalid);

  checkOptionalNumber(input.efficiencyEta, 'efficiencyEta', 'unit_open_closed', invalid);
  checkOptionalNumber(input.maxDutyCycle, 'maxDutyCycle', 'unit_open_closed', invalid);
  checkOptionalNumber(input.minIsatRatio, 'minIsatRatio', 'positive', invalid);
  checkOptionalNumber(input.ilimMinA, 'ilimMinA', 'positive', invalid);
  checkOptionalNumber(input.inductorIsatA, 'inductorIsatA', 'positive', invalid);
  checkOptionalNumber(input.esrMaxOhm, 'esrMaxOhm', 'nonneg', invalid);
  checkOptionalNumber(input.maxRippleVpp, 'maxRippleVpp', 'positive', invalid);
  checkOptionalInterval(input.coutEffectiveF, 'coutEffectiveF', 'positive', invalid);
  checkOptionalNumber(input.loadDumpDeltaIA, 'loadDumpDeltaIA', 'positive', invalid);
  checkOptionalNumber(input.maxLoadDumpOvershootV, 'maxLoadDumpOvershootV', 'positive', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'buck_fb/1',
      target: input.target,
      assertionId: 'buck.params',
      metric: 'params',
      unit: '',
      missing,
      invalid,
      detail: 'Incomplete or invalid Buck inputs.',
      scopeLimitations,
    });
  }

  const vsetMin = input.vrefV.min * (1 + input.rTopOhm.min / input.rBotOhm.max);
  const vsetMax = input.vrefV.max * (1 + input.rTopOhm.max / input.rBotOhm.min);
  const vsetNom = nomOf(input.vrefV) * (1 + nomOf(input.rTopOhm) / nomOf(input.rBotOhm));
  const vsetOk = vsetMin >= input.targetVoutV.min && vsetMax <= input.targetVoutV.max;
  assertions.push({
    id: 'buck.vset_corners',
    metric: 'vset_v',
    unit: 'V',
    verdict: vsetOk ? 'PASS' : 'FAIL',
    nominalValue: Number(vsetNom.toFixed(4)),
    worstValue: Number(vsetMax.toFixed(4)),
    margin: Number(Math.min(vsetMin - input.targetVoutV.min, input.targetVoutV.max - vsetMax).toFixed(4)),
    detail: `Buck Vset band [${vsetMin.toFixed(4)}, ${vsetMax.toFixed(4)}]V vs [${input.targetVoutV.min}, ${input.targetVoutV.max}]V.`,
  });

  // P1-16: First verify Buck step-down feasibility across minimum Vin and maximum duty cycle D_max.
  const eta = input.efficiencyEta ?? 1.0;
  const dMax = input.maxDutyCycle ?? 1.0;
  const voutReqMax = Math.max(vsetMax, input.targetVoutV.min);
  const dReqAtVinMin = voutReqMax / (input.vinV.min * eta);
  const feasibleAtVinMin = input.vinV.min >= vsetMax && Number.isFinite(dReqAtVinMin) && dReqAtVinMin <= dMax;
  assertions.push({
    id: 'buck.vin_headroom',
    metric: 'duty_max_req',
    unit: 'ratio',
    verdict: feasibleAtVinMin ? 'PASS' : 'FAIL',
    worstValue: Number.isFinite(dReqAtVinMin) ? Number(dReqAtVinMin.toFixed(4)) : undefined,
    limit: dMax,
    margin: Number.isFinite(dReqAtVinMin) ? Number((dMax - dReqAtVinMin).toFixed(4)) : undefined,
    cornerDescription: `Vin_min=${input.vinV.min}V, Vset_max=${vsetMax.toFixed(4)}V, eta=${eta}, D_max=${dMax}`,
    detail: feasibleAtVinMin
      ? `Buck feasible at Vin_min=${input.vinV.min}V: required D=${dReqAtVinMin.toFixed(4)} <= D_max=${dMax} (Vset_max=${vsetMax.toFixed(4)}V).`
      : `Infeasible Buck operating point: Vin_min=${input.vinV.min}V cannot regulate Vset_max=${vsetMax.toFixed(4)}V (required D=${dReqAtVinMin.toFixed(4)} vs D_max=${dMax}, eta=${eta}).`,
  });

  // Evaluate worst-case positive CCM inductor ripple ΔIL over feasible [Vin_min, Vin_max] x [Vset_min, Vset_max]
  // including endpoints AND parabola stationary point Vout* = Vin / 2 (TI SLVA477C Body p.2 Eq.(1)-(2)).
  const denomLF = input.inductanceH.min * input.fswHz.min;
  let deltaIlMax = -1;
  let worstD = NaN;
  let worstVin = NaN;
  let worstVout = NaN;
  const vinCandidates = input.vinV.min === input.vinV.max ? [input.vinV.max] : [input.vinV.min, input.vinV.max];
  for (const vin of vinCandidates) {
    const voutCandidates: number[] = [vsetMin, vsetMax];
    const vStat = 0.5 * vin;
    if (vStat > vsetMin && vStat < vsetMax) voutCandidates.push(vStat);
    for (const vout of voutCandidates) {
      if (vin < vout) continue;
      const d = vout / (vin * eta);
      if (!Number.isFinite(d) || d <= 0 || d > dMax) continue;
      const dil = ((vin - vout) * d) / denomLF;
      if (Number.isFinite(dil) && dil >= 0 && dil > deltaIlMax) {
        deltaIlMax = dil;
        worstD = d;
        worstVin = vin;
        worstVout = vout;
      }
    }
  }

  const hasFeasiblePoint = deltaIlMax >= 0 && Number.isFinite(deltaIlMax);
  if (!hasFeasiblePoint) {
    if (isFinitePositive(input.ilimMinA)) {
      assertions.push({
        id: 'buck.ilim_headroom',
        metric: 'imaxout_a',
        unit: 'A',
        verdict: 'FAIL',
        limit: input.ioutMaxA,
        detail: `Cannot certify ILIM headroom: no feasible step-down operating point (Vin=[${input.vinV.min},${input.vinV.max}]V < Vset=[${vsetMin.toFixed(4)},${vsetMax.toFixed(4)}]V).`,
      });
    }
    if (isFinitePositive(input.inductorIsatA)) {
      assertions.push({
        id: 'buck.inductor_isat_margin',
        metric: 'isat_ratio',
        unit: 'x',
        verdict: 'FAIL',
        limit: input.minIsatRatio ?? 1.3,
        detail: `Cannot certify inductor Isat margin: Buck operating point is physically infeasible (Vin_max=${input.vinV.max}V < Vset_min=${vsetMin.toFixed(4)}V or D > D_max).`,
      });
    } else {
      missing.push('inductorIsatA');
      assertions.push({
        id: 'buck.inductor_isat_margin',
        metric: 'isat_ratio',
        unit: 'x',
        verdict: 'UNKNOWN',
        missingEvidence: ['inductorIsatA'],
        detail: 'Buck operating point is infeasible and inductorIsatA is missing.',
      });
    }
    if (isFinitePositive(input.maxRippleVpp)) {
      assertions.push({
        id: 'buck.output_ripple',
        metric: 'ripple_vpp',
        unit: 'V',
        verdict: 'FAIL',
        limit: input.maxRippleVpp,
        detail: `Cannot certify output ripple: Buck operating point is infeasible (negative/undefined ΔIL disallowed).`,
      });
    }
    return {
      template: 'buck_fb/1',
      target: input.target,
      verdict: aggregateVerdict(assertions),
      assertions,
      missingEvidence: Array.from(new Set(missing)),
      scopeLimitations,
    };
  }

  const ipkMax = input.ioutMaxA + 0.5 * deltaIlMax;
  const reqRatio = input.minIsatRatio ?? 1.3;

  if (isFinitePositive(input.ilimMinA)) {
    // TI SLVA477C p.3 Eq.(3): IMAXOUT = ILIM,min - ΔIL / 2 >= Iout,req
    const iMaxOut = input.ilimMinA - 0.5 * deltaIlMax;
    const marginA = iMaxOut - input.ioutMaxA;
    assertions.push({
      id: 'buck.ilim_headroom',
      metric: 'imaxout_a',
      unit: 'A',
      verdict: Number.isFinite(marginA) && marginA >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(iMaxOut.toFixed(4)),
      limit: input.ioutMaxA,
      margin: Number(marginA.toFixed(4)),
      cornerDescription: `SLVA477C Body p.2 Eq.(1) Vin=${worstVin}V, Vout=${worstVout.toFixed(4)}V, D=${worstD.toFixed(4)} (eta=${eta}), ΔIL=${deltaIlMax.toFixed(4)}A, Ipk=${ipkMax.toFixed(4)}A`,
      detail: `IMAXOUT=${iMaxOut.toFixed(4)}A (ILIM_min=${input.ilimMinA}A - ΔIL/2) vs required ${input.ioutMaxA}A (Ipk=${ipkMax.toFixed(4)}A).`,
    });
  }

  if (!isFinitePositive(input.inductorIsatA)) {
    missing.push('inductorIsatA');
    assertions.push({
      id: 'buck.inductor_isat_margin',
      metric: 'isat_ratio',
      unit: 'x',
      verdict: 'UNKNOWN',
      worstValue: Number(ipkMax.toFixed(3)),
      missingEvidence: ['inductorIsatA'],
      detail: `Computed worst-case Ipk=${ipkMax.toFixed(3)}A (ΔIL=${deltaIlMax.toFixed(3)}A), but inductorIsatA is missing.`,
    });
  } else {
    const ratio = input.inductorIsatA / ipkMax;
    const margin = ratio - reqRatio;
    assertions.push({
      id: 'buck.inductor_isat_margin',
      metric: 'isat_ratio',
      unit: 'x',
      verdict: Number.isFinite(margin) && margin >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(ratio.toFixed(3)),
      limit: reqRatio,
      margin: Number(margin.toFixed(3)),
      cornerDescription: `Vin=${worstVin}V, L_min=${(input.inductanceH.min * 1e6).toFixed(2)}uH, eta=${eta}, Ipk=${ipkMax.toFixed(3)}A`,
      detail: `Isat/Ipk=${ratio.toFixed(3)}x vs required >= ${reqRatio}x (Isat=${input.inductorIsatA}A, Ipk=${ipkMax.toFixed(3)}A).`,
    });
  }

  // Optional TI SLVA477C p.5 Eqs.(12)-(13): steady-state ripple upper bound (small-L corner)
  if (isFinitePositive(input.maxRippleVpp)) {
    if (!isValidInterval(input.coutEffectiveF)) {
      missing.push('coutEffectiveF');
      assertions.push({
        id: 'buck.output_ripple',
        metric: 'ripple_vpp',
        unit: 'V',
        verdict: 'UNKNOWN',
        limit: input.maxRippleVpp,
        missingEvidence: ['coutEffectiveF'],
        detail: 'Missing DC-bias derated effective Cout (coutEffectiveF); nominal MLCC capacitance cannot sign off ripple.',
      });
    } else {
      const dvCap = deltaIlMax / (8 * input.fswHz.min * input.coutEffectiveF.min);
      const dvEsr = (input.esrMaxOhm ?? 0) * deltaIlMax;
      const dvUpper = dvCap + dvEsr;
      const marginV = input.maxRippleVpp - dvUpper;
      const rippleValid = Number.isFinite(dvUpper) && dvUpper >= 0 && Number.isFinite(marginV);
      assertions.push({
        id: 'buck.output_ripple',
        metric: 'ripple_vpp',
        unit: 'V',
        verdict: rippleValid && marginV >= 0 ? 'PASS' : 'FAIL',
        worstValue: Number.isFinite(dvUpper) ? Number(dvUpper.toFixed(6)) : undefined,
        limit: input.maxRippleVpp,
        margin: Number.isFinite(marginV) ? Number(marginV.toFixed(6)) : undefined,
        cornerDescription: `Small-L corner L_min=${(input.inductanceH.min * 1e6).toFixed(2)}uH, Ceff_min=${(input.coutEffectiveF.min * 1e6).toFixed(2)}uF`,
        detail: `Conservative ripple sum ${(dvUpper * 1e3).toFixed(3)}mVpp (ΔVc=${(dvCap * 1e3).toFixed(3)}mV + ΔVesr=${(dvEsr * 1e3).toFixed(3)}mV) vs ${(input.maxRippleVpp * 1e3).toFixed(2)}mVpp.`,
      });
    }
  }

  // Optional TI SLVA477C p.5 Eq.(14): load-dump overshoot capacitance (LARGE-L corner!)
  if (isFinitePositive(input.loadDumpDeltaIA) && isFinitePositive(input.maxLoadDumpOvershootV)) {
    const cMinOsF = (input.loadDumpDeltaIA * input.loadDumpDeltaIA * input.inductanceH.max) / (2 * vsetMin * input.maxLoadDumpOvershootV);
    if (!isValidInterval(input.coutEffectiveF)) {
      missing.push('coutEffectiveF');
      assertions.push({
        id: 'buck.load_dump_overshoot',
        metric: 'cout_eff_uf',
        unit: 'uF',
        verdict: 'UNKNOWN',
        limit: Number((cMinOsF * 1e6).toFixed(3)),
        missingEvidence: ['coutEffectiveF'],
        detail: `Load-dump requires Ceff >= ${(cMinOsF * 1e6).toFixed(3)}uF (at L_max), but coutEffectiveF is missing.`,
      });
    } else {
      const marginUf = (input.coutEffectiveF.min - cMinOsF) * 1e6;
      assertions.push({
        id: 'buck.load_dump_overshoot',
        metric: 'cout_eff_uf',
        unit: 'uF',
        verdict: marginUf >= 0 ? 'PASS' : 'FAIL',
        worstValue: Number((input.coutEffectiveF.min * 1e6).toFixed(3)),
        limit: Number((cMinOsF * 1e6).toFixed(3)),
        margin: Number(marginUf.toFixed(3)),
        cornerDescription: `Large-L corner L_max=${(input.inductanceH.max * 1e6).toFixed(2)}uH, ΔI=${input.loadDumpDeltaIA}A, VOS=${(input.maxLoadDumpOvershootV * 1e3).toFixed(1)}mV`,
        detail: `Ceff_min=${(input.coutEffectiveF.min * 1e6).toFixed(3)}uF vs required Cout_min_OS=${(cMinOsF * 1e6).toFixed(3)}uF (SLVA477C Eq.14).`,
      });
    }
  }

  return {
    template: 'buck_fb/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations: [
      'Uses TI SLVA477C Body p.2 Eq.(1) D=Vout/(Vin,max*eta) [NOT Appendix p.7 Eq.(15) typo].',
      'Verify min on/off time, bootstrap cap, DCM ripple, capacitor RMS current, and loop compensation separately.',
    ],
  };
}

// ============================================================================
// 6. crystal_osc/1 — ST AN2867 Rev 25 Pierce oscillator gain margin & drive level
// ============================================================================
export interface CrystalOscInput {
  target: string;
  freqHz: number;
  clSpecPf: number;
  cl1Pf: number;
  cl2Pf: number;
  cStrayPf: MinMaxInterval;
  c0Pf: number;
  esrMaxOhm: number;
  /** Optional external series limiting resistor on OSC_OUT (Ohm). */
  rExtOhm?: number;
  /** MCU oscillator transconductance gm (A/V), or gmCritMax (A/V) for newer STM32. */
  gmAV?: number;
  gmCritMaxAV?: number;
  minGainMargin?: number;
  /** Optional RMS crystal current (A) & max allowed crystal drive level (W). */
  iqRmsA?: number;
  dlCrystalMaxW?: number;
}

export function verifyCrystalOscillator(input: CrystalOscInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = [
    'AN2867 fundamental Pierce oscillator math; actual Cs must be verified via measured board frequency & negative-resistance RADD test.',
  ];

  checkRequiredNumber(input.freqHz, 'freqHz', 'positive', missing, invalid);
  checkRequiredNumber(input.clSpecPf, 'clSpecPf', 'positive', missing, invalid);
  checkRequiredNumber(input.cl1Pf, 'cl1Pf', 'positive', missing, invalid);
  checkRequiredNumber(input.cl2Pf, 'cl2Pf', 'positive', missing, invalid);
  checkRequiredInterval(input.cStrayPf, 'cStrayPf', false, missing, invalid);
  checkRequiredNumber(input.c0Pf, 'c0Pf', 'nonneg', missing, invalid);
  checkRequiredNumber(input.esrMaxOhm, 'esrMaxOhm', 'nonneg', missing, invalid);
  checkOptionalNumber(input.rExtOhm, 'rExtOhm', 'nonneg', invalid);
  checkOptionalNumber(input.gmAV, 'gmAV', 'positive', invalid);
  checkOptionalNumber(input.gmCritMaxAV, 'gmCritMaxAV', 'positive', invalid);
  checkOptionalNumber(input.minGainMargin, 'minGainMargin', 'positive', invalid);
  checkOptionalNumber(input.iqRmsA, 'iqRmsA', 'positive', invalid);
  checkOptionalNumber(input.dlCrystalMaxW, 'dlCrystalMaxW', 'positive', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'crystal_osc/1',
      target: input.target,
      assertionId: 'xtal.inputs',
      metric: 'inputs',
      unit: '',
      missing,
      invalid,
      detail: 'Missing or invalid crystal oscillator parameters.',
      scopeLimitations,
    });
  }

  const rTotal = input.esrMaxOhm + (input.rExtOhm ?? 0);
  if (!Number.isFinite(rTotal) || rTotal <= 0) {
    return buildInputIssueReport({
      template: 'crystal_osc/1',
      target: input.target,
      assertionId: 'xtal.gain_margin',
      metric: 'gm_over_gmcrit',
      unit: 'x',
      missing: [],
      invalid: ['esrMaxOhm + rExtOhm must be strictly > 0 (zero crystal resistance causes degenerate gmcrit=0 / Infinity margin)'],
      detail: 'Invalid zero/non-positive crystal series resistance (ESR + R_ext).',
      scopeLimitations,
    });
  }

  const cSeriesPf = (input.cl1Pf * input.cl2Pf) / (input.cl1Pf + input.cl2Pf);
  const clActualNomPf = cSeriesPf + nomOf(input.cStrayPf);
  const clActualMaxPf = cSeriesPf + input.cStrayPf.max;
  const omega = 2 * Math.PI * input.freqHz;
  const cTotF = (input.c0Pf + clActualMaxPf) * 1e-12;
  // AN2867 exact equation: gmcrit = 4 * (ESR + RExt) * (2*pi*F)^2 * (C0 + CL)^2
  const gmCritAV = 4 * rTotal * omega * omega * cTotF * cTotF;
  const gmCritMaV = gmCritAV * 1e3;

  if (!Number.isFinite(gmCritAV) || gmCritAV <= 0) {
    return {
      template: 'crystal_osc/1',
      target: input.target,
      verdict: 'UNKNOWN',
      assertions: [{
        id: 'xtal.gain_margin',
        metric: 'gmcrit_mA_V',
        unit: 'mA/V',
        verdict: 'UNKNOWN',
        detail: `Derived gmcrit (${gmCritAV}) is non-finite or non-positive; halted evaluation.`,
      }],
      missingEvidence: ['finite_gmcrit'],
      scopeLimitations,
    };
  }

  if (isFinitePositive(input.gmAV)) {
    const reqMargin = input.minGainMargin ?? 5.0;
    const gmMargin = input.gmAV / gmCritAV;
    const marginFinite = Number.isFinite(gmMargin);
    assertions.push({
      id: 'xtal.gain_margin',
      metric: 'gm_over_gmcrit',
      unit: 'x',
      verdict: marginFinite ? (gmMargin >= reqMargin ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: marginFinite ? Number(gmMargin.toFixed(2)) : undefined,
      limit: reqMargin,
      margin: marginFinite ? Number((gmMargin - reqMargin).toFixed(2)) : undefined,
      cornerDescription: `ESR+RExt=${rTotal}Ω, CL_max=${clActualMaxPf.toFixed(2)}pF, gmcrit=${gmCritMaV.toFixed(4)}mA/V`,
      detail: marginFinite
        ? `Gain margin=${gmMargin.toFixed(2)}x vs >= ${reqMargin}x (gmcrit=${gmCritMaV.toFixed(4)}mA/V, CL_nom=${clActualNomPf.toFixed(2)}pF).`
        : 'Derived crystal gain margin is non-finite; halted evaluation.',
    });
  } else if (isFinitePositive(input.gmCritMaxAV)) {
    const marginAV = input.gmCritMaxAV - gmCritAV;
    assertions.push({
      id: 'xtal.gmcrit_vs_max',
      metric: 'gmcrit_mA_V',
      unit: 'mA/V',
      verdict: Number.isFinite(marginAV) ? (marginAV >= 0 ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number(gmCritMaV.toFixed(4)),
      limit: Number((input.gmCritMaxAV * 1e3).toFixed(4)),
      margin: Number((marginAV * 1e3).toFixed(4)),
      detail: `gmcrit=${gmCritMaV.toFixed(4)}mA/V vs Gm_crit_max=${(input.gmCritMaxAV * 1e3).toFixed(4)}mA/V.`,
    });
  } else {
    missing.push('gmAV or gmCritMaxAV');
    assertions.push({
      id: 'xtal.gain_margin',
      metric: 'gmcrit_mA_V',
      unit: 'mA/V',
      verdict: 'UNKNOWN',
      worstValue: Number(gmCritMaV.toFixed(4)),
      missingEvidence: ['gmAV or gmCritMaxAV'],
      detail: `Computed gmcrit=${gmCritMaV.toFixed(4)}mA/V, but MCU gm / Gm_crit_max not supplied.`,
    });
  }

  if (isFinitePositive(input.iqRmsA) && isFinitePositive(input.dlCrystalMaxW)) {
    const dlW = input.esrMaxOhm * input.iqRmsA * input.iqRmsA;
    const dlUw = dlW * 1e6;
    const limUw = input.dlCrystalMaxW * 1e6;
    const rExtSuggest = 1 / (omega * input.cl2Pf * 1e-12);
    const dlFinite = Number.isFinite(dlW) && Number.isFinite(dlUw);
    assertions.push({
      id: 'xtal.drive_level',
      metric: 'dl_uW',
      unit: 'uW',
      verdict: dlFinite ? (dlW <= input.dlCrystalMaxW ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: dlFinite ? Number(dlUw.toFixed(2)) : undefined,
      limit: Number(limUw.toFixed(2)),
      margin: dlFinite ? Number((limUw - dlUw).toFixed(2)) : undefined,
      detail: !dlFinite
        ? 'Derived crystal drive level is non-finite; halted evaluation.'
        : dlW <= input.dlCrystalMaxW
          ? `Drive level ${dlUw.toFixed(2)}uW <= ${limUw.toFixed(2)}uW.`
          : `Overdrive ${dlUw.toFixed(2)}uW > ${limUw.toFixed(2)}uW! Suggested initial RExt≈${rExtSuggest.toFixed(0)}Ω (re-verify gmcrit with ESR+RExt!).`,
    });
  }

  return {
    template: 'crystal_osc/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations,
  };
}

// ============================================================================
// 7. esd_stub/1 — TI SLVA680 ESD transient overshoot from L_stub + L_gnd
// ============================================================================
export interface EsdStubInput {
  target: string;
  vbrTvsV: number;
  rDynTvsOhm: number;
  iEsdPeakA: number;
  diDtAs: number;
  lStubNh: number;
  lGndNh: number;
  protectedIcAbsMaxV?: number;
}

export function verifyEsdStubOvershoot(input: EsdStubInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const scopeLimitations = [
    'Lumped inductance SLVA680 first-order peak estimate; does not substitute IEC 61000-4-2 gun testing or TLP characterization.',
  ];

  checkRequiredNumber(input.vbrTvsV, 'vbrTvsV', 'positive', missing, invalid);
  checkRequiredNumber(input.rDynTvsOhm, 'rDynTvsOhm', 'nonneg', missing, invalid);
  checkRequiredNumber(input.iEsdPeakA, 'iEsdPeakA', 'positive', missing, invalid);
  checkRequiredNumber(input.diDtAs, 'diDtAs', 'nonneg', missing, invalid);
  checkRequiredNumber(input.lStubNh, 'lStubNh', 'nonneg', missing, invalid);
  checkRequiredNumber(input.lGndNh, 'lGndNh', 'nonneg', missing, invalid);
  checkOptionalNumber(input.protectedIcAbsMaxV, 'protectedIcAbsMaxV', 'positive', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'esd_stub/1',
      target: input.target,
      assertionId: 'esd.transient_overshoot_v',
      metric: 'v_esd_peak_v',
      unit: 'V',
      missing,
      invalid,
      detail: 'Missing or invalid ESD stub / TVS parameters (parasitic inductances and dynamic resistance must be non-negative).',
      scopeLimitations,
    });
  }

  const vClampStatic = input.vbrTvsV + input.iEsdPeakA * input.rDynTvsOhm;
  const vStub = input.lStubNh * 1e-9 * input.diDtAs;
  const vGnd = input.lGndNh * 1e-9 * input.diDtAs;
  const vTotal = vClampStatic + vStub + vGnd;

  if (!Number.isFinite(vTotal) || vTotal < 0) {
    return {
      template: 'esd_stub/1',
      target: input.target,
      verdict: 'UNKNOWN',
      assertions: [{
        id: 'esd.transient_overshoot_v',
        metric: 'v_esd_peak_v',
        unit: 'V',
        verdict: 'UNKNOWN',
        detail: 'Derived ESD transient peak voltage is non-finite; halted evaluation.',
      }],
      missingEvidence: ['finite_esd_peak'],
      scopeLimitations,
    };
  }

  const assertions: ElectricalAssertion[] = [];
  if (!isFinitePositive(input.protectedIcAbsMaxV)) {
    missing.push('protectedIcAbsMaxV');
    assertions.push({
      id: 'esd.transient_overshoot_v',
      metric: 'v_esd_peak_v',
      unit: 'V',
      verdict: 'UNKNOWN',
      worstValue: Number(vTotal.toFixed(2)),
      missingEvidence: ['protectedIcAbsMaxV'],
      detail: `V_ESD=${vTotal.toFixed(2)}V (static=${vClampStatic.toFixed(2)}V + ΔV_stub=${vStub.toFixed(2)}V + ΔV_gnd=${vGnd.toFixed(2)}V); IC abs-max missing.`,
    });
  } else {
    const marginV = input.protectedIcAbsMaxV - vTotal;
    assertions.push({
      id: 'esd.transient_overshoot_v',
      metric: 'v_esd_peak_v',
      unit: 'V',
      verdict: Number.isFinite(marginV) ? (marginV >= 0 ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number(vTotal.toFixed(2)),
      limit: input.protectedIcAbsMaxV,
      margin: Number(marginV.toFixed(2)),
      detail: `Peak V_ESD=${vTotal.toFixed(2)}V (ΔV_stub=${vStub.toFixed(2)}V, ΔV_gnd=${vGnd.toFixed(2)}V) vs IC limit ${input.protectedIcAbsMaxV}V.`,
    });
  }

  return {
    template: 'esd_stub/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: missing,
    scopeLimitations,
  };
}

// ============================================================================
// 8. logic_levels/1 + led_series/1 + opamp/1 — Compact worst-case DC checks
// ============================================================================
export interface LogicLevelsInput {
  target: string;
  vohMinV: number;
  volMaxV: number;
  vihMinV: number;
  vilMaxV: number;
  vddDriverMaxV: number;
  vinAbsMaxReceiverV: number;
  minNoiseMarginV?: number;
}

export function verifyLogicLevels(input: LogicLevelsInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const scopeLimitations = ['Static DC thresholds; verify power-off back-powering / I_off spec and AC timing separately.'];

  checkRequiredNumber(input.vohMinV, 'vohMinV', 'finite', missing, invalid);
  checkRequiredNumber(input.volMaxV, 'volMaxV', 'finite', missing, invalid);
  checkRequiredNumber(input.vihMinV, 'vihMinV', 'finite', missing, invalid);
  checkRequiredNumber(input.vilMaxV, 'vilMaxV', 'finite', missing, invalid);
  checkRequiredNumber(input.vddDriverMaxV, 'vddDriverMaxV', 'positive', missing, invalid);
  checkRequiredNumber(input.vinAbsMaxReceiverV, 'vinAbsMaxReceiverV', 'positive', missing, invalid);
  checkOptionalNumber(input.minNoiseMarginV, 'minNoiseMarginV', 'nonneg', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'logic_levels/1',
      target: input.target,
      assertionId: 'logic.params',
      metric: 'nm_v',
      unit: 'V',
      missing,
      invalid,
      detail: 'Missing or invalid logic level thresholds.',
      scopeLimitations,
    });
  }

  const minNm = input.minNoiseMarginV ?? 0.1;
  const nmh = input.vohMinV - input.vihMinV;
  const nml = input.vilMaxV - input.volMaxV;
  const ovMargin = input.vinAbsMaxReceiverV - input.vddDriverMaxV;
  const assertions: ElectricalAssertion[] = [
    {
      id: 'logic.nmh',
      metric: 'nmh_v',
      unit: 'V',
      verdict: Number.isFinite(nmh) ? (nmh >= minNm ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number(nmh.toFixed(3)),
      limit: minNm,
      margin: Number((nmh - minNm).toFixed(3)),
      detail: `NMH = VOH_min(${input.vohMinV}V) - VIH_min(${input.vihMinV}V) = ${nmh.toFixed(3)}V.`,
    },
    {
      id: 'logic.nml',
      metric: 'nml_v',
      unit: 'V',
      verdict: Number.isFinite(nml) ? (nml >= minNm ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number(nml.toFixed(3)),
      limit: minNm,
      margin: Number((nml - minNm).toFixed(3)),
      detail: `NML = VIL_max(${input.vilMaxV}V) - VOL_max(${input.volMaxV}V) = ${nml.toFixed(3)}V.`,
    },
    {
      id: 'logic.overvoltage',
      metric: 'abs_max_margin_v',
      unit: 'V',
      verdict: Number.isFinite(ovMargin) ? (ovMargin >= 0 ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number(input.vddDriverMaxV.toFixed(3)),
      limit: input.vinAbsMaxReceiverV,
      margin: Number(ovMargin.toFixed(3)),
      detail: `Driver Vdd_max(${input.vddDriverMaxV}V) vs Receiver Vin_abs_max(${input.vinAbsMaxReceiverV}V).`,
    },
  ];
  return {
    template: 'logic_levels/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: [],
    scopeLimitations,
  };
}

export interface LedSeriesInput {
  target: string;
  vsV: MinMaxInterval;
  vfV: MinMaxInterval;
  vDriverDropV?: MinMaxInterval;
  rOhm: MinMaxInterval;
  maxLedCurrentMa: number;
  rRatedPowerW: number;
  powerDerating?: number;
}

export function verifyLedSeries(input: LedSeriesInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const scopeLimitations = ['Piecewise-constant Vf corner envelope; verify Vf(I,T) curve at extreme currents.'];

  checkRequiredInterval(input.vsV, 'vsV', true, missing, invalid);
  checkRequiredInterval(input.vfV, 'vfV', true, missing, invalid);
  checkOptionalInterval(input.vDriverDropV, 'vDriverDropV', 'nonneg', invalid);
  checkRequiredInterval(input.rOhm, 'rOhm', true, missing, invalid);
  checkRequiredNumber(input.maxLedCurrentMa, 'maxLedCurrentMa', 'positive', missing, invalid);
  checkRequiredNumber(input.rRatedPowerW, 'rRatedPowerW', 'positive', missing, invalid);
  checkOptionalNumber(input.powerDerating, 'powerDerating', 'unit_open_closed', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'led_series/1',
      target: input.target,
      assertionId: 'led.params',
      metric: 'i_led_max_mA',
      unit: 'mA',
      missing,
      invalid,
      detail: 'Missing or invalid LED series resistor parameters.',
      scopeLimitations,
    });
  }

  const vDrvMin = input.vDriverDropV ? input.vDriverDropV.min : 0;
  const vDrvMax = input.vDriverDropV ? input.vDriverDropV.max : 0;
  const iMaxA = Math.max(0, (input.vsV.max - input.vfV.min - vDrvMin) / input.rOhm.min);
  const iMinA = Math.max(0, (input.vsV.min - input.vfV.max - vDrvMax) / input.rOhm.max);
  const prMaxW = iMaxA * iMaxA * input.rOhm.min;
  const pLimitW = input.rRatedPowerW * (input.powerDerating ?? 0.5);
  const assertions: ElectricalAssertion[] = [
    {
      id: 'led.current_max',
      metric: 'i_led_max_mA',
      unit: 'mA',
      verdict: Number.isFinite(iMaxA) && Number.isFinite(iMinA) ? (iMaxA * 1e3 <= input.maxLedCurrentMa && iMinA > 0 ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number((iMaxA * 1e3).toFixed(3)),
      limit: input.maxLedCurrentMa,
      margin: Number((input.maxLedCurrentMa - iMaxA * 1e3).toFixed(3)),
      detail: `LED current range [${(iMinA * 1e3).toFixed(2)}, ${(iMaxA * 1e3).toFixed(2)}]mA vs max ${input.maxLedCurrentMa}mA.`,
    },
    {
      id: 'led.resistor_power',
      metric: 'p_res_max_W',
      unit: 'W',
      verdict: Number.isFinite(prMaxW) && Number.isFinite(pLimitW) ? (prMaxW <= pLimitW ? 'PASS' : 'FAIL') : 'UNKNOWN',
      worstValue: Number(prMaxW.toFixed(4)),
      limit: Number(pLimitW.toFixed(4)),
      margin: Number((pLimitW - prMaxW).toFixed(4)),
      detail: `Worst-case resistor power ${prMaxW.toFixed(4)}W vs derated limit ${pLimitW.toFixed(4)}W.`,
    },
  ];
  return {
    template: 'led_series/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: [],
    scopeLimitations,
  };
}

// ============================================================================
// 9. sar_adc_bucket/1 — TI SLAA571A SAR-ADC charge-bucket settling & cutoff
// ============================================================================
export interface SarAdcBucketInput {
  target: string;
  /** ADC resolution in bits (e.g., 12, 16). */
  resolutionBits: number;
  /** Sampling rate f_sar (Hz), max sampling rate gives shortest acquisition window. */
  sampleRateHz: number;
  /** Maximum ADC conversion time t_conv (s). */
  tConvMaxS: number;
  /** Optional device minimum acquisition time t_acq,min (s). */
  tAcqDeviceMinS?: number;
  /** External series filter/isolation resistor R_FLT (Ohm). */
  rFltOhm: MinMaxInterval;
  /** Optional upstream source impedance R_S (Ohm), defaults to { min: 0, max: 0 }. */
  rSourceOhm?: MinMaxInterval;
  /** Effective external charge-bucket capacitor C_FLT (F). */
  cFltEffectiveF?: MinMaxInterval;
  /** Internal ADC sample-and-hold capacitor C_SH for the selected input range (F). */
  cShF?: number;
  /** Optional continuous-input -3 dB cutoff target band (Hz). */
  targetCutoffHz?: MinMaxInterval;
}

export function verifySarAdcChargeBucket(input: SarAdcBucketInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = ['TI SLAA571A single-stage passive RC charge-redistribution model; does not model 2-stage ladders or active op-amp loop stability.'];
  checkRequiredNumber(input.resolutionBits, 'resolutionBits', 'positive', missing, invalid);
  checkRequiredNumber(input.sampleRateHz, 'sampleRateHz', 'positive', missing, invalid);
  checkRequiredNumber(input.tConvMaxS, 'tConvMaxS', 'nonneg', missing, invalid);
  checkRequiredInterval(input.rFltOhm, 'rFltOhm', false, missing, invalid);
  checkRequiredInterval(input.cFltEffectiveF, 'cFltEffectiveF', true, missing, invalid);
  checkRequiredNumber(input.cShF, 'cShF', 'positive', missing, invalid);
  checkOptionalInterval(input.rSourceOhm, 'rSourceOhm', 'nonneg', invalid);
  checkOptionalNumber(input.tAcqDeviceMinS, 'tAcqDeviceMinS', 'positive', invalid);
  checkOptionalInterval(input.targetCutoffHz, 'targetCutoffHz', 'positive', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'sar_adc_bucket/1',
      target: input.target,
      assertionId: 'sar.params',
      metric: 'params',
      unit: '',
      missing,
      invalid,
      detail: 'Missing or invalid SAR-ADC charge-bucket evidence (C_SH / C_FLT / timing).',
      scopeLimitations,
    });
  }

  const rSrc: MinMaxInterval = input.rSourceOhm && isValidInterval(input.rSourceOhm, false) ? input.rSourceOhm : { min: 0, nom: 0, max: 0 };
  const cFlt = input.cFltEffectiveF!;
  const cSh = input.cShF!;
  const tAcqS = 1 / input.sampleRateHz - input.tConvMaxS;

  if (isFinitePositive(input.tAcqDeviceMinS)) {
    const devMarginUs = (tAcqS - input.tAcqDeviceMinS) * 1e6;
    assertions.push({
      id: 'sar.device_min_tacq',
      metric: 't_acq_us',
      unit: 'us',
      verdict: devMarginUs >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number((tAcqS * 1e6).toFixed(3)),
      limit: Number((input.tAcqDeviceMinS * 1e6).toFixed(3)),
      margin: Number(devMarginUs.toFixed(3)),
      detail: `Available t_acq=${(tAcqS * 1e6).toFixed(3)}us vs device min ${(input.tAcqDeviceMinS * 1e6).toFixed(3)}us.`,
    });
  }

  // Evaluate required settling time k3*tau across C_FLT endpoints AND non-monotonic stationary point
  // C_FLT + C_SH = 2^(N+1) * C_SH / e (Wave-4B S2 §2.1 exact calculus insight!)
  const twoPow = Math.pow(2, input.resolutionBits + 1);
  const cStat = (twoPow * cSh) / Math.E - cSh;
  const candidateCaps = [cFlt.min, cFlt.max];
  if (cStat > cFlt.min && cStat < cFlt.max) candidateCaps.push(cStat);

  const rTotMax = rSrc.max + input.rFltOhm.max;
  const rTotNom = nomOf(rSrc) + nomOf(input.rFltOhm);

  const evalSettle = (rTot: number, cVal: number) => {
    const alpha = cVal / cSh;
    const ratio = twoPow / (1 + alpha);
    const k3 = ratio > 1 ? Math.log(ratio) : 0;
    const tau = rTot * (cVal + cSh);
    return { alpha, k3, tau, reqS: k3 * tau };
  };

  const nomEval = evalSettle(rTotNom, nomOf(cFlt));
  let worstEval = evalSettle(rTotMax, candidateCaps[0]);
  let worstCap = candidateCaps[0];
  for (const cVal of candidateCaps.slice(1)) {
    const ev = evalSettle(rTotMax, cVal);
    if (ev.reqS > worstEval.reqS) {
      worstEval = ev;
      worstCap = cVal;
    }
  }

  const settleMarginUs = (tAcqS - worstEval.reqS) * 1e6;
  assertions.push({
    id: 'sar.settling_half_lsb',
    metric: 't_settle_us',
    unit: 'us',
    verdict: tAcqS > 0 && settleMarginUs >= 0 ? 'PASS' : 'FAIL',
    nominalValue: Number((nomEval.reqS * 1e6).toFixed(3)),
    worstValue: Number((worstEval.reqS * 1e6).toFixed(3)),
    limit: Number((tAcqS * 1e6).toFixed(3)),
    margin: Number(settleMarginUs.toFixed(3)),
    cornerDescription: `R_tot_max=${rTotMax.toFixed(1)}Ω, C_FLT=${(worstCap * 1e9).toFixed(3)}nF, α=${worstEval.alpha.toFixed(1)}, k3=${worstEval.k3.toFixed(4)}`,
    detail: `Required 0.5-LSB settling k3*τ=${(worstEval.reqS * 1e6).toFixed(3)}us vs t_acq=${(tAcqS * 1e6).toFixed(3)}us (margin ${settleMarginUs.toFixed(3)}us).`,
  });

  // Continuous-input -3 dB cutoff: f_-3dB = 1 / [2*pi*(R_S + R_FLT)*C_FLT]
  const fCutNom = 1 / (2 * Math.PI * rTotNom * nomOf(cFlt));
  const fCutMin = 1 / (2 * Math.PI * rTotMax * cFlt.max);
  const fCutMax = 1 / (2 * Math.PI * Math.max(1e-12, rSrc.min + input.rFltOhm.min) * cFlt.min);
  if (input.targetCutoffHz && isValidInterval(input.targetCutoffHz)) {
    const ok = fCutMin >= input.targetCutoffHz.min && fCutMax <= input.targetCutoffHz.max;
    assertions.push({
      id: 'sar.continuous_cutoff',
      metric: 'f_3db_hz',
      unit: 'Hz',
      verdict: ok ? 'PASS' : 'FAIL',
      nominalValue: Number(fCutNom.toFixed(2)),
      worstValue: Number(fCutMin.toFixed(2)),
      margin: Number(Math.min(fCutMin - input.targetCutoffHz.min, input.targetCutoffHz.max - fCutMax).toFixed(2)),
      detail: `Continuous input f_-3dB band [${fCutMin.toFixed(1)}, ${fCutMax.toFixed(1)}]Hz (nom ${fCutNom.toFixed(1)}Hz) vs [${input.targetCutoffHz.min}, ${input.targetCutoffHz.max}]Hz.`,
    });
  }

  return {
    template: 'sar_adc_bucket/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations: [
      'TI SLAA571A Eqs.(1)-(12) first-order single-stage RC charge-bucket recovery model (full-scale step to 0.5 LSB).',
      'Active op-amp driver stability must be verified at the op-amp pin BEFORE R_FLT (TI SLYT701).',
    ],
  };
}

// ============================================================================
// 10. thermal_budget/1 — TI SLVA462 junction/heatsink stack & ST AN5036 Psi_JT
// ============================================================================
export interface ThermalBudgetInput {
  target: string;
  /** Worst-case steady-state power dissipation P_D (W). */
  powerMaxW: number;
  /** Max allowed junction temperature T_J,max (°C), e.g., 125 or 150. */
  tjMaxC: number;
  /** Optional thermal derating margin (°C), defaults to 0 (e.g., 15°C for industrial design). */
  safetyMarginC?: number;
  /** Worst-case ambient air temperature T_A,max (°C), TI SLVA462 p.3 (35-45°C fan / 50-60°C enclosed). */
  ambientMaxC?: number;
  /** Board-level junction-to-ambient thermal resistance θ_JA (°C/W). */
  thetaJaCW?: number;
  /** Heatsink stack components: θ_JC + θ_CS + θ_SA (°C/W), TI SLVA462 p.2. */
  thetaJcCW?: number;
  thetaCsCW?: number;
  thetaSaCW?: number;
  /** Optional measured package top-case temperature T_T (°C) + characterization parameter Ψ_JT (°C/W) per ST AN5036. */
  measuredTopTempC?: number;
  psiJtCW?: number;
}

export function verifyThermalBudget(input: ThermalBudgetInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const limitations: string[] = [];
  const scopeLimitations = ['Steady-state 1D thermal network (TI SLVA462 / ST AN5036); ignores transient pulse SOA and multi-heat-source board coupling.'];
  checkRequiredNumber(input.powerMaxW, 'powerMaxW', 'positive', missing, invalid);
  checkRequiredNumber(input.tjMaxC, 'tjMaxC', 'positive', missing, invalid);
  checkOptionalNumber(input.safetyMarginC, 'safetyMarginC', 'nonneg', invalid);
  checkOptionalNumber(input.ambientMaxC, 'ambientMaxC', 'finite', invalid);
  checkOptionalNumber(input.thetaJaCW, 'thetaJaCW', 'positive', invalid);
  checkOptionalNumber(input.thetaJcCW, 'thetaJcCW', 'nonneg', invalid);
  checkOptionalNumber(input.thetaCsCW, 'thetaCsCW', 'nonneg', invalid);
  checkOptionalNumber(input.thetaSaCW, 'thetaSaCW', 'nonneg', invalid);
  checkOptionalNumber(input.measuredTopTempC, 'measuredTopTempC', 'finite', invalid);
  checkOptionalNumber(input.psiJtCW, 'psiJtCW', 'nonneg', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'thermal_budget/1',
      target: input.target,
      assertionId: 'thermal.params',
      metric: 'params',
      unit: '',
      missing,
      invalid,
      detail: 'Incomplete or invalid thermal inputs.',
      scopeLimitations,
    });
  }
  const tjAllowed = input.tjMaxC - (input.safetyMarginC ?? 0);

  let hasThermalPath = false;

  // Path A: Measured package top temperature + Psi_JT (ST AN5036 gold standard for in-situ measurement!)
  if (typeof input.measuredTopTempC === 'number' && Number.isFinite(input.measuredTopTempC) && isFiniteNonNeg(input.psiJtCW)) {
    hasThermalPath = true;
    const tjMeas = input.measuredTopTempC + input.psiJtCW * input.powerMaxW;
    const marginC = tjAllowed - tjMeas;
    assertions.push({
      id: 'thermal.tj_psi_jt',
      metric: 'tj_c',
      unit: 'degC',
      verdict: marginC >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(tjMeas.toFixed(2)),
      limit: Number(tjAllowed.toFixed(2)),
      margin: Number(marginC.toFixed(2)),
      cornerDescription: `ST AN5036 T_J = T_T(${input.measuredTopTempC}C) + Psi_JT(${input.psiJtCW}C/W) * Pd(${input.powerMaxW}W)`,
      detail: `In-situ estimated T_J=${tjMeas.toFixed(2)}°C vs limit ${tjAllowed.toFixed(2)}°C (margin ${marginC.toFixed(2)}°C).`,
    });
  }

  // Path B: Heatsink stack θ_JC + θ_CS + θ_SA (TI SLVA462 p.2)
  if (isFiniteNonNeg(input.thetaJcCW) && isFiniteNonNeg(input.thetaCsCW) && typeof input.ambientMaxC === 'number' && Number.isFinite(input.ambientMaxC)) {
    const thetaSaMaxReq = (tjAllowed - input.ambientMaxC) / input.powerMaxW - input.thetaJcCW - input.thetaCsCW;
    if (isFiniteNonNeg(input.thetaSaCW)) {
      hasThermalPath = true;
      const thetaTot = input.thetaJcCW + input.thetaCsCW + input.thetaSaCW;
      const tjCalc = input.ambientMaxC + input.powerMaxW * thetaTot;
      const marginC = tjAllowed - tjCalc;
      assertions.push({
        id: 'thermal.heatsink_stack',
        metric: 'tj_c',
        unit: 'degC',
        verdict: marginC >= 0 && thetaSaMaxReq >= 0 ? 'PASS' : 'FAIL',
        worstValue: Number(tjCalc.toFixed(2)),
        limit: Number(tjAllowed.toFixed(2)),
        margin: Number(marginC.toFixed(2)),
        cornerDescription: `SLVA462 θ_tot=${thetaTot.toFixed(2)}C/W (θ_SA_max_req=${thetaSaMaxReq.toFixed(2)}C/W)`,
        detail:
          thetaSaMaxReq <= 0
            ? `Impossible passive heatsink budget: θ_SA_max=${thetaSaMaxReq.toFixed(2)}°C/W <= 0 even with infinite heatsink (T_J=${tjCalc.toFixed(2)}°C)!`
            : `Heatsink stack T_J=${tjCalc.toFixed(2)}°C vs ${tjAllowed.toFixed(2)}°C (req θ_SA <= ${thetaSaMaxReq.toFixed(2)}°C/W, actual ${input.thetaSaCW}°C/W).`,
      });
    } else {
      hasThermalPath = true;
      assertions.push({
        id: 'thermal.heatsink_requirement',
        metric: 'theta_sa_max_cw',
        unit: 'degC/W',
        verdict: thetaSaMaxReq > 0 ? 'UNKNOWN' : 'FAIL',
        worstValue: Number(thetaSaMaxReq.toFixed(2)),
        limit: 0,
        margin: Number(thetaSaMaxReq.toFixed(2)),
        missingEvidence: thetaSaMaxReq > 0 ? ['thetaSaCW'] : undefined,
        detail:
          thetaSaMaxReq <= 0
            ? `No passive heatsink can meet T_J <= ${tjAllowed}°C: required θ_SA_max=${thetaSaMaxReq.toFixed(2)}°C/W <= 0!`
            : `Requires heatsink θ_SA <= ${thetaSaMaxReq.toFixed(2)}°C/W (thetaSaCW not provided).`,
      });
      if (thetaSaMaxReq > 0) missing.push('thetaSaCW');
    }
  }

  // Path C: Board-level θ_JA screen (TI SLVA462 p.2 with JEDEC board caveat)
  if (isFinitePositive(input.thetaJaCW) && typeof input.ambientMaxC === 'number' && Number.isFinite(input.ambientMaxC)) {
    hasThermalPath = true;
    const tjJa = input.ambientMaxC + input.powerMaxW * input.thetaJaCW;
    const marginC = tjAllowed - tjJa;
    assertions.push({
      id: 'thermal.tj_theta_ja',
      metric: 'tj_c',
      unit: 'degC',
      verdict: marginC >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(tjJa.toFixed(2)),
      limit: Number(tjAllowed.toFixed(2)),
      margin: Number(marginC.toFixed(2)),
      cornerDescription: `SLVA462 T_J = T_A(${input.ambientMaxC}C) + Pd(${input.powerMaxW}W) * θ_JA(${input.thetaJaCW}C/W)`,
      detail: `θ_JA estimate T_J=${tjJa.toFixed(2)}°C vs ${tjAllowed.toFixed(2)}°C (margin ${marginC.toFixed(2)}°C).`,
    });
    limitations.push('Datasheet θ_JA is measured on a standardized JEDEC test board; dense multi-heat-source PCBs require in-situ T_T + Ψ_JT verification (ST AN5036).');
  }

  if (!hasThermalPath) {
    missing.push('thetaJaCW|thetaJcCW+thetaCsCW+thetaSaCW|measuredTopTempC+psiJtCW');
    assertions.push({
      id: 'thermal.path',
      metric: 'tj_c',
      unit: 'degC',
      verdict: 'UNKNOWN',
      missingEvidence: ['thermal resistance path (thetaJaCW / heatsink stack / psiJtCW) & ambientMaxC'],
      detail: 'No valid thermal path provided; cannot certify junction temperature.',
    });
  }

  return {
    template: 'thermal_budget/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: Array.from(new Set(missing)),
    scopeLimitations: [
      'TI SLVA462 steady-state 1D thermal resistance network; verify transient pulse heating and neighboring heat sources separately.',
      ...limitations,
    ],
  };
}

// ============================================================================
// 11. inrush_slew/1 — TI SLVA670A capacitive inrush current I = C_L * dV / dt
// ============================================================================
export interface InrushSlewInput {
  target: string;
  /** Rail voltage being switched (V). */
  vRailV: MinMaxInterval;
  /** Total downstream bulk + decoupling load capacitance C_LOAD (F). */
  cLoadF?: MinMaxInterval;
  /** Output voltage rise time dt (s), e.g., load-switch controlled rise time (min rise time is worst case!). */
  riseTimeS?: MinMaxInterval;
  /** Maximum acceptable peak inrush current (A), e.g., upstream rail / load-switch limit. */
  maxInrushA: number;
}

export function verifyInrushCurrent(input: InrushSlewInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = ['TI SLVA670A constant-slew capacitive charging model I_inrush = C_LOAD * dV/dt; ignores steady DC load during ramp and nonlinear MOSFET SOA.'];
  checkRequiredInterval(input.vRailV, 'vRailV', true, missing, invalid);
  checkRequiredInterval(input.cLoadF, 'cLoadF', true, missing, invalid);
  checkRequiredInterval(input.riseTimeS, 'riseTimeS', true, missing, invalid);
  checkRequiredNumber(input.maxInrushA, 'maxInrushA', 'positive', missing, invalid);

  if (missing.length > 0 || invalid.length > 0) {
    return buildInputIssueReport({
      template: 'inrush_slew/1',
      target: input.target,
      assertionId: 'inrush.params',
      metric: 'i_inrush_a',
      unit: 'A',
      missing,
      invalid,
      detail: 'Missing or invalid C_LOAD, riseTimeS, or rail bounds for TI SLVA670A inrush check.',
      scopeLimitations,
    });
  }

  const cLoad = input.cLoadF!;
  const tRise = input.riseTimeS!;
  const iNom = (nomOf(cLoad) * nomOf(input.vRailV)) / nomOf(tRise);
  // Worst case: max C_LOAD, max V_rail, MIN rise time
  const iWorst = (cLoad.max * input.vRailV.max) / tRise.min;
  const reqRiseMinS = (cLoad.max * input.vRailV.max) / input.maxInrushA;
  const marginA = input.maxInrushA - iWorst;

  assertions.push({
    id: 'inrush.peak_current',
    metric: 'i_inrush_a',
    unit: 'A',
    verdict: marginA >= 0 ? 'PASS' : 'FAIL',
    nominalValue: Number(iNom.toFixed(4)),
    worstValue: Number(iWorst.toFixed(4)),
    limit: input.maxInrushA,
    margin: Number(marginA.toFixed(4)),
    cornerDescription: `SLVA670A C_max=${(cLoad.max * 1e6).toFixed(2)}uF, V_max=${input.vRailV.max}V, dt_min=${(tRise.min * 1e6).toFixed(2)}us (req dt >= ${(reqRiseMinS * 1e6).toFixed(2)}us)`,
    detail: `Worst-case I_inrush=${iWorst.toFixed(4)}A (nom ${iNom.toFixed(4)}A) vs limit ${input.maxInrushA}A; min safe rise time=${(reqRiseMinS * 1e6).toFixed(2)}us.`,
  });

  return {
    template: 'inrush_slew/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: [],
    scopeLimitations: [
      'TI SLVA670A p.7 linear-ramp model I_inrush = C_LOAD * dV/dt; add active load current during startup and verify switch thermal SOA separately.',
    ],
  };
}

// ============================================================================
// 12. pmos_revpol/1 — TI SLVA139 high-side PMOS reverse-battery Vgs & power
// ============================================================================
export interface PmosRevPolInput {
  target: string;
  /** Input/battery operating voltage range (V). */
  vinV: MinMaxInterval;
  /** Optional gate-source Zener clamp voltage range (V) if installed. */
  vZenerClampV?: MinMaxInterval;
  /** PMOS absolute maximum |V_GS| rating (V), e.g., 20 V or 12 V. */
  vgsAbsMaxV: number;
  /** Minimum |V_GS| at which R_DS(on) is guaranteed (V) — NEVER use bare V_GS(th)! */
  vgsFullOnReqV: number;
  /** Maximum load current (A). */
  iLoadMaxA: number;
  /** Worst-case hot R_DS(on) at vgsFullOnReqV (Ohm). */
  rdsOnMaxOhm: number;
  /** Derated allowable steady-state MOSFET power dissipation (W). */
  maxPowerW: number;
}

export function verifyPmosReversePolarity(input: PmosRevPolInput): ElectricalTemplateReport {
  const missing: string[] = [];
  const invalid: string[] = [];
  const assertions: ElectricalAssertion[] = [];
  const scopeLimitations = ['TI SLVA139 Fig.3 single high-side PMOS blocks reverse battery polarity ONLY, NOT reverse current when Vout > Vin (use back-to-back FETs per TI SLVA948).'];
  checkRequiredInterval(input.vinV, 'vinV', true, missing, invalid);
  checkRequiredNumber(input.vgsAbsMaxV, 'vgsAbsMaxV', 'positive', missing, invalid);
  checkRequiredNumber(input.vgsFullOnReqV, 'vgsFullOnReqV', 'positive', missing, invalid);
  checkRequiredNumber(input.iLoadMaxA, 'iLoadMaxA', 'positive', missing, invalid);
  checkRequiredNumber(input.rdsOnMaxOhm, 'rdsOnMaxOhm', 'positive', missing, invalid);
  checkRequiredNumber(input.maxPowerW, 'maxPowerW', 'positive', missing, invalid);
  checkOptionalInterval(input.vZenerClampV, 'vZenerClampV', 'positive', invalid);

  if (missing.length > 0 || invalid.length > 0) {
    const hasNegVin = invalid.some((msg) => msg.startsWith('vinV:'));
    return buildInputIssueReport({
      template: 'pmos_revpol/1',
      target: input.target,
      assertionId: 'pmos.params',
      metric: 'params',
      unit: '',
      missing,
      invalid,
      detail: hasNegVin
        ? 'Incomplete or invalid PMOS reverse-polarity parameters. Note: vinV must be the positive normal operating input range (e.g. {min:4.75, nom:5, max:5.25}); reverse polarity (-vinV.max) is evaluated automatically.'
        : 'Incomplete or invalid PMOS reverse-polarity parameters.',
      scopeLimitations,
    });
  }

  const vgsMax = input.vZenerClampV && isValidInterval(input.vZenerClampV)
    ? Math.min(input.vinV.max, input.vZenerClampV.max)
    : input.vinV.max;
  const vgsMin = input.vZenerClampV && isValidInterval(input.vZenerClampV)
    ? Math.min(input.vinV.min, input.vZenerClampV.min)
    : input.vinV.min;

  // 1. Gate oxide breakdown check (|V_GS_max| <= 0.9 * abs_max or <= abs_max)
  const vgsOxMargin = input.vgsAbsMaxV - vgsMax;
  assertions.push({
    id: 'pmos.vgs_oxide_limit',
    metric: 'vgs_max_v',
    unit: 'V',
    verdict: vgsOxMargin >= 0 ? 'PASS' : 'FAIL',
    worstValue: Number(vgsMax.toFixed(3)),
    limit: input.vgsAbsMaxV,
    margin: Number(vgsOxMargin.toFixed(3)),
    detail:
      vgsOxMargin < 0
        ? `Gate oxide overvoltage! |V_GS_max|=${vgsMax.toFixed(2)}V > abs max ${input.vgsAbsMaxV}V — install gate-source Zener clamp + series resistor!`
        : `Gate oxide safe: |V_GS_max|=${vgsMax.toFixed(2)}V <= ${input.vgsAbsMaxV}V (margin ${vgsOxMargin.toFixed(2)}V).`,
  });

  // 2. Full enhancement at minimum battery voltage
  const enhMargin = vgsMin - input.vgsFullOnReqV;
  assertions.push({
    id: 'pmos.vgs_min_enhancement',
    metric: 'vgs_min_v',
    unit: 'V',
    verdict: enhMargin >= 0 ? 'PASS' : 'FAIL',
    worstValue: Number(vgsMin.toFixed(3)),
    limit: input.vgsFullOnReqV,
    margin: Number(enhMargin.toFixed(3)),
    detail: `Min gate drive |V_GS_min|=${vgsMin.toFixed(2)}V vs required full-on ${input.vgsFullOnReqV}V (margin ${enhMargin.toFixed(2)}V).`,
  });

  // 3. Steady-state conduction power & voltage drop
  const pdMax = input.iLoadMaxA * input.iLoadMaxA * input.rdsOnMaxOhm;
  const vDropMax = input.iLoadMaxA * input.rdsOnMaxOhm;
  const pMargin = input.maxPowerW - pdMax;
  assertions.push({
    id: 'pmos.conduction_power',
    metric: 'pd_max_w',
    unit: 'W',
    verdict: pMargin >= 0 ? 'PASS' : 'FAIL',
    worstValue: Number(pdMax.toFixed(4)),
    limit: input.maxPowerW,
    margin: Number(pMargin.toFixed(4)),
    detail: `Conduction loss Pd=${pdMax.toFixed(4)}W (Vdrop=${(vDropMax * 1e3).toFixed(1)}mV at ${input.iLoadMaxA}A) vs budget ${input.maxPowerW}W.`,
  });

  return {
    template: 'pmos_revpol/1',
    target: input.target,
    verdict: aggregateVerdict(assertions),
    assertions,
    missingEvidence: [],
    scopeLimitations: [
      'TI SLVA139 p.2 Fig.3 topology (Drain to input, Source to load): blocks reverse battery installation ONLY.',
      'Does NOT block reverse current when Vout > Vin (body diode conducts); use back-to-back FETs (TI SLVA948) or an ideal-diode controller for bidirectional blocking.',
    ],
  };
}

// ============================================================================
// Unified Tier-1 (13 Analytical Calculators) + Optional Tier-2 (`MNA_SIM`) Dispatch
// ============================================================================

export type ElectricalTemplateName =
  | 'i2c_pullup'
  | 'lc_filter'
  | 'rc_filter'
  | 'ldo_feedback'
  | 'buck_power_stage'
  | 'crystal_osc'
  | 'esd_stub'
  | 'logic_levels'
  | 'led_series'
  | 'sar_adc_bucket'
  | 'thermal_budget'
  | 'inrush_slew'
  | 'pmos_revpol';

export const ELECTRICAL_TIER1_TEMPLATES: readonly ElectricalTemplateName[] = [
  'i2c_pullup',
  'lc_filter',
  'rc_filter',
  'ldo_feedback',
  'buck_power_stage',
  'crystal_osc',
  'esd_stub',
  'logic_levels',
  'led_series',
  'sar_adc_bucket',
  'thermal_budget',
  'inrush_slew',
  'pmos_revpol',
];

function normalizeTemplateName(raw: string): ElectricalTemplateName | null {
  const key = raw.trim().toLowerCase().replace(/\/\d+$/, '').replace(/-/g, '_');
  const aliases: Record<string, ElectricalTemplateName> = {
    i2c_pullup: 'i2c_pullup',
    lc_filter: 'lc_filter',
    rc_filter: 'rc_filter',
    ldo_feedback: 'ldo_feedback',
    ldo_fb: 'ldo_feedback',
    buck_power_stage: 'buck_power_stage',
    buck_fb: 'buck_power_stage',
    buck: 'buck_power_stage',
    crystal_osc: 'crystal_osc',
    crystal: 'crystal_osc',
    esd_stub: 'esd_stub',
    logic_levels: 'logic_levels',
    led_series: 'led_series',
    sar_adc_bucket: 'sar_adc_bucket',
    sar_adc: 'sar_adc_bucket',
    thermal_budget: 'thermal_budget',
    inrush_slew: 'inrush_slew',
    inrush: 'inrush_slew',
    pmos_revpol: 'pmos_revpol',
    pmos_rev_pol: 'pmos_revpol',
  };
  return aliases[key] ?? null;
}

export const ELECTRICAL_TEMPLATE_SCHEMAS: Readonly<Record<ElectricalTemplateName, string>> = Object.freeze({
  i2c_pullup:
    'net:str, vpuV:iv, pullupResistorsOhm:iv[], busCapacitancePf?:iv, maxRiseTimeNs:num, volMaxV:num, iolGuaranteedMa?:num (iv={min,nom?,max})',
  lc_filter:
    'target:str, inductanceH:num, capacitanceF:num, loadResistanceOhm?:num, targetCutoffHz?:iv, maxPeakingDb?:num',
  rc_filter:
    'target:str, resistorOhm:iv, effectiveCapF:iv, sourceResistanceOhm?:iv, loadResistanceOhm?:iv, targetCutoffHz:iv',
  ldo_feedback:
    'target:str, vrefV:iv, rTopOhm:iv, rBotOhm:iv, ifbA?:iv, vinV:iv, vdropMaxV?:num, ioutMaxA?:num, igndMaxA?:num, targetVoutV:iv, maxPowerW?:num',
  buck_power_stage:
    'target:str, vrefV:iv, rTopOhm:iv, rBotOhm:iv, vinV:iv, inductanceH:iv, fswHz:iv, ioutMaxA:num, targetVoutV:iv, inductorIsatA?:num, minIsatRatio?:num, efficiencyEta?:num, maxDutyCycle?:num, ilimMinA?:num, coutEffectiveF?:iv, esrMaxOhm?:num, maxRippleVpp?:num, loadDumpDeltaIA?:num, maxLoadDumpOvershootV?:num',
  crystal_osc:
    'target:str, freqHz:num, clSpecPf:num, cl1Pf:num, cl2Pf:num, cStrayPf:iv, c0Pf:num, esrMaxOhm:num, rExtOhm?:num, gmAV?:num, gmCritMaxAV?:num, minGainMargin?:num, iqRmsA?:num, dlCrystalMaxW?:num',
  esd_stub:
    'target:str, vbrTvsV:num, rDynTvsOhm:num, iEsdPeakA:num, diDtAs:num, lStubNh:num, lGndNh:num, protectedIcAbsMaxV?:num',
  logic_levels:
    'target:str, vohMinV:num, volMaxV:num, vihMinV:num, vilMaxV:num, vddDriverMaxV:num, vinAbsMaxReceiverV:num, minNoiseMarginV?:num',
  led_series:
    'target:str, vsV:iv, vfV:iv, vDriverDropV?:iv, rOhm:iv, maxLedCurrentMa:num, rRatedPowerW:num, powerDerating?:num',
  sar_adc_bucket:
    'target:str, resolutionBits:num, sampleRateHz:num, tConvMaxS:num, tAcqDeviceMinS?:num, rFltOhm:iv, rSourceOhm?:iv, cFltEffectiveF:iv, cShF:num, targetCutoffHz?:iv',
  thermal_budget:
    'target:str, powerMaxW:num, tjMaxC:num, safetyMarginC?:num, ambientMaxC?:num, thetaJaCW?:num, thetaJcCW?:num, thetaCsCW?:num, thetaSaCW?:num, measuredTopTempC?:num, psiJtCW?:num',
  inrush_slew:
    'target:str, vRailV:iv, cLoadF?:iv, riseTimeS?:iv, maxInrushA:num',
  pmos_revpol:
    'target:str, vinV:iv, vZenerClampV?:iv, vgsAbsMaxV:num, vgsFullOnReqV:num, iLoadMaxA:num, rdsOnMaxOhm:num, maxPowerW:num',
});

const STRICT_NUMERIC_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const TIER1_STRING_PARAM_KEYS = new Set([
  'target',
  'net',
  'label',
  'note',
  'description',
  'template',
  'missingEvidence',
]);
const MNA_ELEMENT_NUMERIC_KEYS = new Set([
  'ohm',
  'farad',
  'vInit',
  'esrOhm',
  'eslH',
  'henry',
  'rSerOhm',
  'qFactor',
  'dcV',
  'acRe',
  'acIm',
  'dcA',
  'gmS',
  'gain',
  'rmOhm',
  'couplingK',
]);

function coerceStrictNumericString(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  if (!trimmed || !STRICT_NUMERIC_STRING_RE.test(trimmed)) return v;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : v;
}

function coerceIntervalObjectStrings(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = { ...o };
  if ('min' in out) out.min = coerceStrictNumericString(out.min);
  if ('nom' in out) out.nom = coerceStrictNumericString(out.nom);
  if ('max' in out) out.max = coerceStrictNumericString(out.max);
  return out;
}

/**
 * Normalize strict finite numeric strings inside untyped tool-call `params`
 * (some LLM gateways serialize numbers inside `Type.Any()` / `Record<string, any>` schemas as strings).
 * Arrays (e.g. `[min, max]` misuse) and unit-suffixed strings (e.g. `"10k"`) remain untouched so
 * strict shape validation still catches them with actionable errors.
 */
export function normalizeTier1Params(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (TIER1_STRING_PARAM_KEYS.has(key)) {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = coerceStrictNumericString(value);
    } else if (Array.isArray(value)) {
      const isObjectArray =
        value.length > 0 && value.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item));
      out[key] = isObjectArray ? value.map((item) => coerceIntervalObjectStrings(item)) : value;
    } else if (value && typeof value === 'object') {
      out[key] = coerceIntervalObjectStrings(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function normalizeMnaAcceptanceSpec(spec?: MnaAcceptanceSpec): MnaAcceptanceSpec | undefined {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return spec;
  const out: MnaAcceptanceSpec = { ...spec };
  if (out.pdnZ11 && typeof out.pdnZ11 === 'object' && !Array.isArray(out.pdnZ11)) {
    out.pdnZ11 = {
      ...out.pdnZ11,
      maxImpedanceOhm: coerceStrictNumericString(out.pdnZ11.maxImpedanceOhm) as number | undefined,
    };
  }
  if (out.sparam2 && typeof out.sparam2 === 'object' && !Array.isArray(out.sparam2)) {
    out.sparam2 = {
      ...out.sparam2,
      ...(out.sparam2.f0Hz !== undefined ? { f0Hz: coerceIntervalObjectStrings(out.sparam2.f0Hz) as MinMaxInterval } : {}),
      ...(out.sparam2.minBandwidthHz !== undefined
        ? { minBandwidthHz: coerceStrictNumericString(out.sparam2.minBandwidthHz) as number }
        : {}),
      ...(out.sparam2.maxIlF0Db !== undefined
        ? { maxIlF0Db: coerceStrictNumericString(out.sparam2.maxIlF0Db) as number }
        : {}),
      ...(out.sparam2.maxS11F0Db !== undefined
        ? { maxS11F0Db: coerceStrictNumericString(out.sparam2.maxS11F0Db) as number }
        : {}),
      ...(out.sparam2.maxRippleDb !== undefined
        ? { maxRippleDb: coerceStrictNumericString(out.sparam2.maxRippleDb) as number }
        : {}),
    };
  }
  if (out.tianAc && typeof out.tianAc === 'object' && !Array.isArray(out.tianAc)) {
    out.tianAc = {
      ...out.tianAc,
      ...(out.tianAc.minPhaseMarginDeg !== undefined
        ? { minPhaseMarginDeg: coerceStrictNumericString(out.tianAc.minPhaseMarginDeg) as number }
        : {}),
      ...(out.tianAc.minGainMarginDb !== undefined
        ? { minGainMarginDb: coerceStrictNumericString(out.tianAc.minGainMarginDb) as number }
        : {}),
      ...(out.tianAc.f0dbHz !== undefined
        ? { f0dbHz: coerceIntervalObjectStrings(out.tianAc.f0dbHz) as MinMaxInterval }
        : {}),
      ...(out.tianAc.maxRevDb !== undefined
        ? { maxRevDb: coerceStrictNumericString(out.tianAc.maxRevDb) as number }
        : {}),
    };
  }
  if (out.tran && typeof out.tran === 'object' && !Array.isArray(out.tran)) {
    out.tran = {
      ...out.tran,
      ...(Array.isArray(out.tran.probeSpecs)
        ? {
            probeSpecs: out.tran.probeSpecs.map((ps) => {
              if (!ps || typeof ps !== 'object' || Array.isArray(ps)) return ps;
              return {
                ...ps,
                ...(ps.vFinal !== undefined ? { vFinal: coerceIntervalObjectStrings(ps.vFinal) as MinMaxInterval } : {}),
                ...(ps.maxOvershootPct !== undefined
                  ? { maxOvershootPct: coerceStrictNumericString(ps.maxOvershootPct) as number }
                  : {}),
                ...(ps.maxSettle12bS !== undefined
                  ? { maxSettle12bS: coerceStrictNumericString(ps.maxSettle12bS) as number }
                  : {}),
                ...(ps.maxSettle16bS !== undefined
                  ? { maxSettle16bS: coerceStrictNumericString(ps.maxSettle16bS) as number }
                  : {}),
              };
            }),
          }
        : {}),
    };
  }
  return out;
}

export function normalizeMnaRequest(
  mna: MnaSimRequestInput & { specs?: MnaAcceptanceSpec },
): MnaSimRequestInput & { specs?: MnaAcceptanceSpec } {
  if (!mna || typeof mna !== 'object' || Array.isArray(mna)) return mna;
  const out: MnaSimRequestInput & { specs?: MnaAcceptanceSpec } = {
    ...mna,
    p1: coerceStrictNumericString(mna.p1) as number,
    p2: coerceStrictNumericString(mna.p2) as number,
    p3: coerceStrictNumericString(mna.p3) as number,
  };
  if (Array.isArray(mna.elements)) {
    out.elements = mna.elements.map((elem) => {
      if (!elem || typeof elem !== 'object' || Array.isArray(elem)) return elem;
      const cloned: Record<string, unknown> = { ...(elem as Record<string, unknown>) };
      for (const key of Object.keys(cloned)) {
        if (MNA_ELEMENT_NUMERIC_KEYS.has(key)) {
          cloned[key] = coerceStrictNumericString(cloned[key]);
        }
      }
      return cloned as MnaSimRequestInput['elements'][number];
    });
  }
  if (Array.isArray(mna.ports)) {
    out.ports = mna.ports.map((port) => {
      if (!port || typeof port !== 'object' || Array.isArray(port)) return port;
      return {
        ...port,
        idx: coerceStrictNumericString(port.idx) as 1 | 2,
        z0Ohm: coerceStrictNumericString(port.z0Ohm) as number,
      };
    });
  }
  if (mna.specs !== undefined) {
    out.specs = normalizeMnaAcceptanceSpec(mna.specs);
  }
  return out;
}

/**
 * Dispatch any of the 13 Tier-1 worst-case analytical electrical verification templates by name.
 */
export function runElectricalVerifyTemplate(
  template: string,
  params: Record<string, unknown>,
): ElectricalTemplateReport {
  const name = normalizeTemplateName(template);
  const coercedParams = normalizeTier1Params(params);
  let report: ElectricalTemplateReport;
  switch (name) {
    case 'i2c_pullup': {
      const normalizedParams =
        typeof coercedParams.net !== 'string' && typeof coercedParams.target === 'string'
          ? { ...coercedParams, net: coercedParams.target }
          : coercedParams;
      report = verifyI2cPullup(normalizedParams as unknown as I2cPullupInput);
      break;
    }
    case 'lc_filter':
      report = verifyLcFilter(coercedParams as unknown as LcFilterInput);
      break;
    case 'rc_filter':
      report = verifyRcFilter(coercedParams as unknown as RcFilterInput);
      break;
    case 'ldo_feedback':
      report = verifyLdoFeedback(coercedParams as unknown as LdoFbInput);
      break;
    case 'buck_power_stage':
      report = verifyBuckPowerStage(coercedParams as unknown as BuckFbInput);
      break;
    case 'crystal_osc':
      report = verifyCrystalOscillator(coercedParams as unknown as CrystalOscInput);
      break;
    case 'esd_stub':
      report = verifyEsdStubOvershoot(coercedParams as unknown as EsdStubInput);
      break;
    case 'logic_levels':
      report = verifyLogicLevels(coercedParams as unknown as LogicLevelsInput);
      break;
    case 'led_series':
      report = verifyLedSeries(coercedParams as unknown as LedSeriesInput);
      break;
    case 'sar_adc_bucket':
      report = verifySarAdcChargeBucket(coercedParams as unknown as SarAdcBucketInput);
      break;
    case 'thermal_budget':
      report = verifyThermalBudget(coercedParams as unknown as ThermalBudgetInput);
      break;
    case 'inrush_slew':
      report = verifyInrushCurrent(coercedParams as unknown as InrushSlewInput);
      break;
    case 'pmos_revpol':
      report = verifyPmosReversePolarity(coercedParams as unknown as PmosRevPolInput);
      break;
    default:
      throw new Error(
        `Unknown electrical verification template: "${template}". Supported: ${ELECTRICAL_TIER1_TEMPLATES.join(', ')}`,
      );
  }
  const hasInputIssues =
    (report.validationErrors && report.validationErrors.length > 0) ||
    report.missingEvidence.length > 0;
  return {
    ...report,
    tier: 'TIER1_ANALYTICAL',
    ...(hasInputIssues ? { expectedSchema: ELECTRICAL_TEMPLATE_SCHEMAS[name] } : {}),
  };
}

export interface MnaAcceptanceSpec {
  sparam2?: {
    f0Hz?: MinMaxInterval;
    minBandwidthHz?: number;
    maxIlF0Db?: number;
    maxS11F0Db?: number;
    maxRippleDb?: number;
  };
  tianAc?: {
    minPhaseMarginDeg?: number;
    minGainMarginDb?: number;
    f0dbHz?: MinMaxInterval;
    maxRevDb?: number;
  };
  pdnZ11?: {
    maxImpedanceOhm?: number;
  };
  tran?: {
    probeSpecs?: Array<{
      label: string;
      vFinal?: MinMaxInterval;
      maxOvershootPct?: number;
      maxSettle12bS?: number;
      maxSettle16bS?: number;
    }>;
  };
}

export interface ElectricalVerifyBatchRequest {
  /** Single Tier-1 template invocation (`template` + `params`), OR batch `checks: [{ template, params }]`. */
  template?: string;
  params?: Record<string, unknown>;
  checks?: Array<{ template: string; params: Record<string, unknown> }>;
  /** Optional Tier-2 pure safe-Rust MNA linear AC/transient verification request. */
  mna?: MnaSimRequestInput & { specs?: MnaAcceptanceSpec };
  /** Optional explicit Tier-2 MNA acceptance criteria (solver run alone is MEASURED_ONLY -> UNKNOWN, NEVER PASS). */
  mnaSpecs?: MnaAcceptanceSpec;
  binPath?: string;
}

export interface MnaTier2Evaluation {
  runStatus: 'ok' | 'unsupported' | 'error';
  measurementStatus: 'MEASURED_ONLY' | 'SPEC_EVALUATED' | 'UNAVAILABLE' | 'ERROR';
  verdict: ElectricalVerdict;
  assertions: ElectricalAssertion[];
  missingEvidence: string[];
}

export interface ElectricalVerifyBatchResponse {
  ok: true;
  tier1: ElectricalTemplateReport[];
  tier2Mna?: MnaSimResultOutput;
  tier2Evaluation?: MnaTier2Evaluation;
  overallVerdict: ElectricalVerdict;
  missingEvidence: string[];
  validationErrors?: string[];
  scopeLimitations: string[];
}

function evaluateMnaAcceptance(
  mna: MnaSimResultOutput,
  spec?: MnaAcceptanceSpec,
): MnaTier2Evaluation {
  const missingEvidence = [...(mna.missingEvidence ?? [])];
  const assertions: ElectricalAssertion[] = [];

  if (!mna.ok) {
    const isErr = mna.status === 'error';
    return {
      runStatus: mna.status,
      measurementStatus: isErr ? 'ERROR' : 'UNAVAILABLE',
      verdict: isErr ? 'FAIL' : 'UNKNOWN',
      assertions: [
        {
          id: `mna.${mna.mode.toLowerCase()}.run`,
          metric: 'solver_status',
          unit: '',
          verdict: isErr ? 'FAIL' : 'UNKNOWN',
          detail: mna.error || `MNA_SIM ${mna.mode} ${mna.status}`,
        },
      ],
      missingEvidence: Array.from(new Set([...missingEvidence, isErr ? 'mna_solver_error' : 'mna_solver_unsupported'])),
    };
  }

  const pushNumLimit = (
    id: string,
    metric: string,
    unit: string,
    measured: number | undefined,
    limit: number,
    op: '<=' | '>=',
    label: string,
  ) => {
    if (typeof measured !== 'number' || !Number.isFinite(measured)) {
      missingEvidence.push(`${id}:non_finite_measurement`);
      assertions.push({
        id,
        metric,
        unit,
        verdict: 'UNKNOWN',
        limit,
        missingEvidence: [`${id}:non_finite_measurement`],
        detail: `${label} is undefined/non-finite (${String(measured)}); cannot evaluate against ${op} ${limit}${unit}.`,
      });
      return;
    }
    const margin = op === '<=' ? limit - measured : measured - limit;
    const pass = margin >= 0;
    assertions.push({
      id,
      metric,
      unit,
      verdict: pass ? 'PASS' : 'FAIL',
      worstValue: Number(measured.toFixed(6)),
      limit,
      margin: Number(margin.toFixed(6)),
      detail: `${label}=${measured} ${unit} vs spec ${op} ${limit} ${unit}.`,
    });
  };

  const pushIntervalCheck = (
    id: string,
    metric: string,
    unit: string,
    measured: number | undefined,
    iv: MinMaxInterval,
    label: string,
  ) => {
    if (!isValidSignedInterval(iv)) {
      assertions.push({
        id,
        metric,
        unit,
        verdict: 'FAIL',
        detail: `${label} spec interval is invalid.`,
      });
      return;
    }
    if (typeof measured !== 'number' || !Number.isFinite(measured)) {
      missingEvidence.push(`${id}:non_finite_measurement`);
      assertions.push({
        id,
        metric,
        unit,
        verdict: 'UNKNOWN',
        missingEvidence: [`${id}:non_finite_measurement`],
        detail: `${label} is undefined/non-finite (${String(measured)}); cannot evaluate against [${iv.min}, ${iv.max}] ${unit}.`,
      });
      return;
    }
    const margin = Math.min(measured - iv.min, iv.max - measured);
    assertions.push({
      id,
      metric,
      unit,
      verdict: margin >= 0 ? 'PASS' : 'FAIL',
      worstValue: Number(measured.toFixed(6)),
      margin: Number(margin.toFixed(6)),
      detail: `${label}=${measured} ${unit} vs [${iv.min}, ${iv.max}] ${unit}.`,
    });
  };

  if (mna.mode === 'PDN_Z11' && mna.pdnZ11 && spec?.pdnZ11) {
    if (spec.pdnZ11.maxImpedanceOhm !== undefined) {
      if (!isFinitePositive(spec.pdnZ11.maxImpedanceOhm)) {
        assertions.push({
          id: 'mna.pdn.zmax',
          metric: 'z_max_ohm',
          unit: 'Ohm',
          verdict: 'FAIL',
          detail: `Invalid PDN maxImpedanceOhm spec: ${spec.pdnZ11.maxImpedanceOhm}`,
        });
      } else {
        pushNumLimit('mna.pdn.zmax', 'z_max_ohm', 'Ohm', mna.pdnZ11.zMaxOhm, spec.pdnZ11.maxImpedanceOhm, '<=', 'PDN Zmax');
      }
    }
  } else if (mna.mode === 'SPARAM2' && mna.sparam2 && spec?.sparam2) {
    const s = spec.sparam2;
    if (s.f0Hz !== undefined) pushIntervalCheck('mna.sparam2.f0', 'f0_hz', 'Hz', mna.sparam2.f0Hz, s.f0Hz, 'SPARAM2 f0');
    if (s.minBandwidthHz !== undefined && isFinitePositive(s.minBandwidthHz)) {
      const bw =
        Number.isFinite(mna.sparam2.fHiHz) && Number.isFinite(mna.sparam2.fLoHz)
          ? mna.sparam2.fHiHz - mna.sparam2.fLoHz
          : NaN;
      pushNumLimit('mna.sparam2.bw', 'bw_hz', 'Hz', bw, s.minBandwidthHz, '>=', 'SPARAM2 -3dB bandwidth');
    }
    if (s.maxIlF0Db !== undefined && isFiniteNumber(s.maxIlF0Db)) {
      pushNumLimit('mna.sparam2.il_f0', 'il_f0_db', 'dB', mna.sparam2.ilF0Db, s.maxIlF0Db, '<=', 'SPARAM2 IL@f0');
    }
    if (s.maxS11F0Db !== undefined && isFiniteNumber(s.maxS11F0Db)) {
      pushNumLimit('mna.sparam2.s11_f0', 's11_f0_db', 'dB', mna.sparam2.s11F0Db, s.maxS11F0Db, '<=', 'SPARAM2 S11@f0');
    }
    if (s.maxRippleDb !== undefined && isFiniteNonNeg(s.maxRippleDb)) {
      pushNumLimit('mna.sparam2.ripple', 'ripple_db', 'dB', mna.sparam2.rippleDb, s.maxRippleDb, '<=', 'SPARAM2 passband ripple');
    }
  } else if (mna.mode === 'TIAN_AC' && mna.tianAc && spec?.tianAc) {
    const s = spec.tianAc;
    if (s.minPhaseMarginDeg !== undefined && isFiniteNumber(s.minPhaseMarginDeg)) {
      pushNumLimit('mna.tian.pm', 'pm_deg', 'deg', mna.tianAc.pmDeg, s.minPhaseMarginDeg, '>=', 'Tian Phase Margin');
    }
    if (s.minGainMarginDb !== undefined && isFiniteNumber(s.minGainMarginDb)) {
      pushNumLimit('mna.tian.gm', 'gm_db', 'dB', mna.tianAc.gmDb, s.minGainMarginDb, '>=', 'Tian Gain Margin');
    }
    if (s.f0dbHz !== undefined) {
      pushIntervalCheck('mna.tian.f0db', 'f_0db_hz', 'Hz', mna.tianAc.f0dbHz, s.f0dbHz, 'Tian 0dB crossover');
    }
    if (s.maxRevDb !== undefined && isFiniteNumber(s.maxRevDb)) {
      pushNumLimit('mna.tian.max_rev', 'max_rev_db', 'dB', mna.tianAc.maxRevDb, s.maxRevDb, '<=', 'Tian reverse transmission');
    }
  } else if (mna.mode === 'TRAN' && mna.tran && spec?.tran?.probeSpecs?.length) {
    for (const ps of spec.tran.probeSpecs) {
      const stat = mna.tran.stats.find((st) => st.label === ps.label);
      if (!stat) {
        missingEvidence.push(`mna.tran.probe:${ps.label}`);
        assertions.push({
          id: `mna.tran.${ps.label}`,
          metric: 'probe',
          unit: '',
          verdict: 'UNKNOWN',
          missingEvidence: [`mna.tran.probe:${ps.label}`],
          detail: `Probe "${ps.label}" not found in TRAN stats.`,
        });
        continue;
      }
      if (ps.vFinal !== undefined) {
        pushIntervalCheck(`mna.tran.${ps.label}.vfinal`, 'v_final', 'V', stat.vFinal, ps.vFinal, `TRAN ${ps.label} vFinal`);
      }
      if (ps.maxOvershootPct !== undefined && isFiniteNonNeg(ps.maxOvershootPct)) {
        pushNumLimit(`mna.tran.${ps.label}.overshoot`, 'overshoot_pct', '%', stat.overshootPct, ps.maxOvershootPct, '<=', `TRAN ${ps.label} overshoot`);
      }
      if (ps.maxSettle12bS !== undefined && isFinitePositive(ps.maxSettle12bS)) {
        pushNumLimit(`mna.tran.${ps.label}.t12b`, 't_settle_12b_s', 's', stat.tSettle12bS, ps.maxSettle12bS, '<=', `TRAN ${ps.label} 12-bit settle`);
      }
      if (ps.maxSettle16bS !== undefined && isFinitePositive(ps.maxSettle16bS)) {
        pushNumLimit(`mna.tran.${ps.label}.t16b`, 't_settle_16b_s', 's', stat.tSettle16bS, ps.maxSettle16bS, '<=', `TRAN ${ps.label} 16-bit settle`);
      }
    }
  }

  // P0-07: Solver completion without acceptance criteria is MEASURED_ONLY -> UNKNOWN (NEVER PASS!).
  if (assertions.length === 0) {
    const specTag = `mnaSpec:${mna.mode}`;
    missingEvidence.push(specTag);
    return {
      runStatus: 'ok',
      measurementStatus: 'MEASURED_ONLY',
      verdict: 'UNKNOWN',
      assertions: [
        {
          id: `mna.${mna.mode.toLowerCase()}.measured_only`,
          metric: 'measurement_only',
          unit: '',
          verdict: 'UNKNOWN',
          missingEvidence: Array.from(new Set(missingEvidence)),
          detail: `MNA_SIM ${mna.mode} measurement completed, but no acceptance target spec was provided (MEASURED_ONLY -> UNKNOWN).`,
        },
      ],
      missingEvidence: Array.from(new Set(missingEvidence)),
    };
  }

  const dedupMissing = Array.from(new Set(missingEvidence));
  let verdict = aggregateVerdict(assertions);
  // P0-07: If ANY missingEvidence exists (e.g., mlccDcBiasCurve / capacitorEsrEsl), NEVER emit PASS!
  if (verdict === 'PASS' && dedupMissing.length > 0) {
    verdict = 'UNKNOWN';
  }

  return {
    runStatus: 'ok',
    measurementStatus: 'SPEC_EVALUATED',
    verdict,
    assertions,
    missingEvidence: dedupMissing,
  };
}

/**
 * Combined Tier-1 analytical + optional Tier-2 Rust `MNA_SIM` verification endpoint helper.
 * Strictly preserves 1:1 batch item alignment and separates solver measurement from spec PASS.
 */
export async function runElectricalVerify(
  req: ElectricalVerifyBatchRequest,
): Promise<ElectricalVerifyBatchResponse> {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw new Error('Electrical verification request must be a JSON object');
  }
  if (req.checks !== undefined && !Array.isArray(req.checks)) {
    throw new Error('Electrical verification field "checks" must be an array');
  }

  const tier1: ElectricalTemplateReport[] = [];
  const validationErrors: string[] = [];

  if (req.template !== undefined) {
    if (typeof req.template !== 'string' || !req.template.trim()) {
      const msg = 'template: required non-empty string';
      validationErrors.push(msg);
      tier1.push({
        template: '<invalid>',
        target: 'root',
        tier: 'TIER1_ANALYTICAL',
        verdict: 'FAIL',
        assertions: [{ id: 'request.invalid_template', metric: 'template', unit: '', verdict: 'FAIL', detail: msg }],
        missingEvidence: [],
        validationErrors: [msg],
        scopeLimitations: [],
      });
    } else if (req.params !== undefined && (typeof req.params !== 'object' || req.params === null || Array.isArray(req.params))) {
      const msg = 'params: must be an object';
      validationErrors.push(msg);
      tier1.push({
        template: req.template,
        target: 'root',
        tier: 'TIER1_ANALYTICAL',
        verdict: 'FAIL',
        assertions: [{ id: 'request.invalid_params', metric: 'params', unit: '', verdict: 'FAIL', detail: msg }],
        missingEvidence: [],
        validationErrors: [msg],
        scopeLimitations: [],
      });
    } else {
      tier1.push(runElectricalVerifyTemplate(req.template, req.params ?? {}));
    }
  }

  // P0-07: Never silently drop batch items missing `template` or invalid; keep 1:1 input/output alignment!
  const checks = req.checks ?? [];
  for (let idx = 0; idx < checks.length; idx++) {
    const item = checks[idx] as unknown as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      const msg = `checks[${idx}]: item must be an object with "template" and "params"`;
      validationErrors.push(msg);
      tier1.push({
        template: '<invalid>',
        target: `checks[${idx}]`,
        tier: 'TIER1_ANALYTICAL',
        verdict: 'FAIL',
        assertions: [{ id: 'request.invalid_item', metric: 'item', unit: '', verdict: 'FAIL', detail: msg }],
        missingEvidence: [],
        validationErrors: [msg],
        scopeLimitations: [],
      });
      continue;
    }
    if (typeof item.template !== 'string' || !item.template.trim()) {
      const msg = `checks[${idx}].template: required non-empty string`;
      validationErrors.push(msg);
      tier1.push({
        template: '<missing>',
        target: `checks[${idx}]`,
        tier: 'TIER1_ANALYTICAL',
        verdict: 'FAIL',
        assertions: [{ id: 'request.missing_template', metric: 'template', unit: '', verdict: 'FAIL', detail: msg }],
        missingEvidence: [],
        validationErrors: [msg],
        scopeLimitations: [],
      });
      continue;
    }
    if (item.params !== undefined && (typeof item.params !== 'object' || item.params === null || Array.isArray(item.params))) {
      const msg = `checks[${idx}].params: must be an object`;
      validationErrors.push(msg);
      tier1.push({
        template: item.template,
        target: `checks[${idx}]`,
        tier: 'TIER1_ANALYTICAL',
        verdict: 'FAIL',
        assertions: [{ id: 'request.invalid_params', metric: 'params', unit: '', verdict: 'FAIL', detail: msg }],
        missingEvidence: [],
        validationErrors: [msg],
        scopeLimitations: [],
      });
      continue;
    }
    const normalized = normalizeTemplateName(item.template);
    if (!normalized) {
      const msg = `checks[${idx}].template: unknown template "${item.template}"`;
      validationErrors.push(msg);
      tier1.push({
        template: item.template,
        target: `checks[${idx}]`,
        tier: 'TIER1_ANALYTICAL',
        verdict: 'FAIL',
        assertions: [{ id: 'request.unknown_template', metric: 'template', unit: '', verdict: 'FAIL', detail: msg }],
        missingEvidence: [],
        validationErrors: [msg],
        scopeLimitations: [],
      });
      continue;
    }
    const rep = runElectricalVerifyTemplate(item.template, (item.params as Record<string, unknown>) ?? {});
    if (rep.validationErrors?.length) {
      validationErrors.push(...rep.validationErrors.map((e) => `checks[${idx}].${e}`));
    }
    tier1.push(rep);
  }

  let tier2Mna: MnaSimResultOutput | undefined;
  let tier2Evaluation: MnaTier2Evaluation | undefined;
  if (req.mna) {
    const normalizedMna = normalizeMnaRequest(req.mna);
    const { specs: inlineSpecs, ...mnaReq } = normalizedMna;
    tier2Mna = await runMnaSimRust(mnaReq, req.binPath ? { binPath: req.binPath } : {});
    tier2Evaluation = evaluateMnaAcceptance(
      tier2Mna,
      normalizeMnaAcceptanceSpec(req.mnaSpecs) ?? inlineSpecs,
    );
  }

  const allVerdicts: ElectricalVerdict[] = tier1.map((r) => r.verdict);
  if (tier2Evaluation) {
    allVerdicts.push(tier2Evaluation.verdict);
  }

  const missingEvidence = Array.from(
    new Set([
      ...tier1.flatMap((r) => r.missingEvidence),
      ...(tier2Evaluation ? tier2Evaluation.missingEvidence : []),
    ]),
  );

  let overallVerdict: ElectricalVerdict = 'UNKNOWN';
  if (allVerdicts.some((v) => v === 'FAIL') || validationErrors.length > 0) overallVerdict = 'FAIL';
  else if (allVerdicts.some((v) => v === 'UNKNOWN') || allVerdicts.length === 0 || missingEvidence.length > 0) overallVerdict = 'UNKNOWN';
  else if (allVerdicts.every((v) => v === 'NA')) overallVerdict = 'NA';
  else overallVerdict = 'PASS';

  const scopeLimitations = Array.from(
    new Set([
      ...tier1.flatMap((r) => r.scopeLimitations),
      ...(tier2Mna ? tier2Mna.scopeLimitations : []),
      ...(req.mna ? MNA_SCOPE_LIMITATIONS : []),
    ]),
  );

  return {
    ok: true,
    tier1,
    ...(tier2Mna ? { tier2Mna } : {}),
    ...(tier2Evaluation ? { tier2Evaluation } : {}),
    overallVerdict,
    missingEvidence,
    ...(validationErrors.length > 0 ? { validationErrors } : {}),
    scopeLimitations,
  };
}
