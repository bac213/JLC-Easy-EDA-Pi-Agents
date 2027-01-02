/**
 * Post-landing PCB Simulation & SI/PI Analysis Service (`eda_pcb_simulate`).
 *
 * Designed exclusively as a read-only verification gate for `pcb_review` (and `general`)
 * after placement/routing has landed on EasyEDA Pro. Zero board mutation.
 *
 * Five deterministic physics/verification suites backed by pure safe-Rust `eda-core-cli`:
 *  1. `dc_ir_drop`          — Real-copper DC resistor-mesh IR-drop & IPC-2152 trace temperature rise.
 *  2. `impedance_crosstalk` — JLCPCB stackup Hammerstad-Jensen Z0 / Zdiff & parallel trace crosstalk (NEXT).
 *  3. `si_pi_geometry`      — Rust `eda_core::si_pi_audit` (R2 decouple loop, R3 diff pair, R4 crystal guard,
 *                             R5 missing bypass bipartite matching, R7 ref-plane return, R8 thermal pad vias).
 *  4. `pdn_ac` & `signal_channel` — Post-layout RLC parasitic extraction -> Rust `eda_core::mna_spice`
 *                             (`PDN_Z11` AC impedance sweep, `SPARAM2` channel S21/S11, `TRAN` step overshoot).
 *  5. `thermal`             — Steady-state power device junction-temp proxy & heat-sensitive neighbor check.
 *
 * Strict honesty contract: missing datasheet parasitics (MLCC DC-bias, exact ESR/ESL, load current)
 * are always surfaced in `assumptions` and `missing_evidence` and never masked as unconditional Pass.
 */

import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { readPcbBrief, readPcbConstraints } from './briefStore.js';
import type { BoundsNm } from './padBounds.js';
import type { createPcbPatchService } from './pcbPatchService.js';
import type { PointNm } from './peripheralTypes.js';
import {
  runMnaSimRust,
  runSiPiAuditWithRustWorker,
  type MnaElementInput,
  type SiPiAuditVerdict,
} from './rustCoreBridge.js';
import { isDedicatedGndPlaneLayer, type Body, type Scene, type SceneTrack, type SceneVia } from './scene.js';

export type PcbSimSuiteName =
  | 'dc_ir_drop'
  | 'impedance_crosstalk'
  | 'si_pi_geometry'
  | 'pdn_ac'
  | 'signal_channel'
  | 'thermal';

export type JlcpcbStackupPresetName = 'jlc_2l_16' | 'jlc_4l_7628' | 'jlc_4l_3313' | 'jlc_6l_3313';

export interface PowerLoadSpec {
  net: string;
  current_a: number;
  voltage_v?: number;
  source_ref?: string;
  max_drop_pct?: number;
  target_impedance_ohm?: number;
}

export interface DiffPairSimSpec {
  name?: string;
  pos_net: string;
  neg_net: string;
  target_zdiff_ohm?: number;
  max_skew_mm?: number;
  min_parallel_ratio?: number;
}

export interface ThermalPowerHint {
  ref: string;
  power_w: number;
  max_tj_c?: number;
}

export interface PcbSimulateOptions {
  analyses?: PcbSimSuiteName[];
  stackup_preset?: JlcpcbStackupPresetName;
  copper_weight_oz?: number;
  ambient_temp_c?: number;
  power_loads?: PowerLoadSpec[];
  diff_pairs?: DiffPairSimSpec[];
  critical_nets?: string[];
  power_dissipation?: ThermalPowerHint[];
  workspaceDir?: string;
  session?: string;
  sceneOverride?: Scene;
  binPath?: string;
}

export type SimSeverity = 'blocker' | 'warn' | 'info';
export type SimRepairHint = 'live_micro' | 'sandbox_repack' | 'none';

export interface PcbSimFinding {
  id: string;
  suite: PcbSimSuiteName;
  rule_id: string;
  status: SiPiAuditVerdict;
  severity: SimSeverity;
  title: string;
  detail: string;
  observed?: string;
  limit?: string;
  nets: string[];
  refs: string[];
  location_mm?: { x: number; y: number };
  repair_hint: SimRepairHint;
}

export interface PcbSimReport {
  ok: boolean;
  verdict: 'pass' | 'fail';
  generated_at: string;
  stackup: {
    preset: JlcpcbStackupPresetName;
    layer_count: number;
    outer_copper_oz: number;
    inner_copper_oz: number;
    dielectric_h_mm: number;
    er: number;
    board_thickness_mm: number;
    has_dedicated_gnd_plane: boolean;
  };
  suites_executed: PcbSimSuiteName[];
  counts: {
    blocker: number;
    warn: number;
    info: number;
    pass: number;
    fail: number;
    unknown: number;
    na: number;
  };
  recommended_repair_scope: 'none' | 'live_micro' | 'sandbox_repack' | 'mixed';
  summary_metrics: {
    dc_ir_drop?: Array<{
      net: string;
      assumed_current_a: number;
      nominal_v: number;
      max_drop_mv: number;
      max_drop_pct: number;
      peak_temp_rise_c: number;
      bottleneck_width_mm: number;
      status: SiPiAuditVerdict;
    }>;
    impedance?: Array<{
      net: string;
      kind: 'single' | 'diff';
      width_mm: number;
      gap_mm?: number;
      z_ohm: number;
      target_ohm?: number;
      status: SiPiAuditVerdict;
    }>;
    pdn_ac?: Array<{
      net: string;
      cap_count: number;
      peak_z_ohm: number;
      peak_freq_mhz: number;
      target_z_ohm: number;
      status: SiPiAuditVerdict;
    }>;
    signal_channel?: Array<{
      net: string;
      length_mm: number;
      via_count: number;
      bw_3db_mhz?: number;
      overshoot_pct?: number;
      rise_time_ns?: number;
      status: SiPiAuditVerdict;
    }>;
    thermal?: Array<{
      ref: string;
      power_w: number;
      thermal_vias: number;
      est_tj_c: number;
      status: SiPiAuditVerdict;
    }>;
  };
  findings: PcbSimFinding[];
  repair_tickets: Array<{
    repair_hint: 'live_micro' | 'sandbox_repack';
    suite: PcbSimSuiteName;
    blocker_count: number;
    warn_count: number;
    nets: string[];
    refs: string[];
    action_summary: string;
  }>;
  assumptions: string[];
  missing_evidence: string[];
  scope_limitations: string[];
  duration_ms: number;
}

interface StackupParams {
  preset: JlcpcbStackupPresetName;
  dielectricHMm: number;
  er: number;
  boardThicknessMm: number;
  innerCopperOz: number;
  inductanceNhPerMm: number;
}

const STACKUP_TABLE: Record<JlcpcbStackupPresetName, StackupParams> = {
  jlc_2l_16: {
    preset: 'jlc_2l_16',
    dielectricHMm: 1.53,
    er: 4.5,
    boardThicknessMm: 1.6,
    innerCopperOz: 0,
    inductanceNhPerMm: 0.85,
  },
  jlc_4l_7628: {
    preset: 'jlc_4l_7628',
    dielectricHMm: 0.2104,
    er: 4.4,
    boardThicknessMm: 1.6,
    innerCopperOz: 0.5,
    inductanceNhPerMm: 0.42,
  },
  jlc_4l_3313: {
    preset: 'jlc_4l_3313',
    dielectricHMm: 0.0994,
    er: 4.05,
    boardThicknessMm: 1.6,
    innerCopperOz: 0.5,
    inductanceNhPerMm: 0.34,
  },
  jlc_6l_3313: {
    preset: 'jlc_6l_3313',
    dielectricHMm: 0.0994,
    er: 4.05,
    boardThicknessMm: 1.6,
    innerCopperOz: 0.5,
    inductanceNhPerMm: 0.32,
  },
};

const GND_RE = /^(?:[adp]?gnd|ground|gnd[_-]?\d*|vss[a-z0-9_]*)$/i;
const PWR_RE = /^(?:vbus|vin|vbat|vdd|vcc|vsys|avdd|dvdd|pvdd|vcore|vref|pwr|\+?3v3|\+?5v|\+?12v|\+?24v|3\.3v|5\.0v|v_\d)/i;
export const HIGH_Z_SENSE_CTRL_RE =
  /(?:^|_)(?:SENSE|SNS|MON|DET|FB|ADC|DIV|REF|EN|PG|FLT|RST|INT|LPD|FD)(?:$|_)/i;
const HS_AGGRESSOR_RE = /(?:clk|sck|sclk|mclk|bclk|pwm|sw|switch|mosi|miso|spi|sdio|usb|dp|dm|tx|rx|can|eth|mdc|mdio|rf|ant)/i;
const VICTIM_RE = /(?:ain|adc|vref|agnd|sens|mic|audio|xtal|osc|xin|xout|rst|reset|nrst|int|irq|sda|scl|i2c|fb|comp)/i;
const CRYSTAL_REF_RE = /^(?:Y|X|XTAL|OSC)\d+/i;
const CRYSTAL_NET_RE = /(?:xtal|osc|xin|xout|osc_in|osc_out|32k|hse|lse)/i;
const POWER_IC_NAME_RE = /(?:ldo|buck|boost|dcdc|ams1117|rt9078|rt9080|tps\d|mp\d{4}|sy8\d|me6211|xc6206|lm\d{3,4}|ao34\d\d|si23\d\d|mosfet|reg)/i;

const nmToMm = (n: number): number => n / 1e6;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const r2 = (v: number): number => Math.round(v * 100) / 100;

function isGndNet(net: string): boolean {
  return GND_RE.test((net ?? '').trim());
}

export function isHighZSenseControlNet(net: string): boolean {
  const s = (net ?? '').trim();
  return Boolean(s) && HIGH_Z_SENSE_CTRL_RE.test(s);
}

function isPowerNet(net: string): boolean {
  const s = (net ?? '').trim();
  if (!s || isGndNet(s) || isHighZSenseControlNet(s)) return false;
  return PWR_RE.test(s);
}

function inferNominalVoltage(net: string): number {
  const u = (net ?? '').toUpperCase();
  if (/24V/.test(u)) return 24;
  if (/15V/.test(u)) return 15;
  if (/12V/.test(u)) return 12;
  if (/9V/.test(u)) return 9;
  if (/5V|VBUS|USB_5/.test(u)) return 5;
  if (/3V3|3\.3V|3V0|3\.0V/.test(u)) return 3.3;
  if (/2V5|2\.5V/.test(u)) return 2.5;
  if (/1V8|1\.8V/.test(u)) return 1.8;
  if (/1V2|1\.2V/.test(u)) return 1.2;
  if (/VBAT|BATT/.test(u)) return 3.7;
  return 3.3;
}

function extractViasFromScene(scene: Scene): SceneVia[] {
  if (Array.isArray(scene.vias) && scene.vias.length > 0) {
    return scene.vias;
  }
  const fallback: SceneVia[] = [];
  for (const o of scene.obstacles ?? []) {
    if (o.type !== 'Via') continue;
    const diaNm = Math.max(250_000, Math.min(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm));
    fallback.push({
      id: o.id,
      net: o.net,
      xNm: Math.round((o.bounds.minXNm + o.bounds.maxXNm) / 2),
      yNm: Math.round((o.bounds.minYNm + o.bounds.maxYNm) / 2),
      holeNm: Math.max(150_000, Math.round(diaNm * 0.55)),
      diameterNm: diaNm,
    });
  }
  return fallback;
}

/** Parse capacitance in Farads from part name/value strings like "100nF", "0.1uF", "22u", "10pF". */
export function parseCapacitanceFarads(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  const m = s.match(/(\d+(?:\.\d+)?)\s*(p|n|u|µ|μ|m)?f?\b/i);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === 'p') return val * 1e-12;
  if (unit === 'n') return val * 1e-9;
  if (unit === 'u' || unit === 'µ' || unit === 'μ') return val * 1e-6;
  if (unit === 'm') return val * 1e-3;
  // Bare capacitor code without unit only if explicitly followed by F
  if (/f\b/i.test(m[0])) return val;
  return null;
}

/** Default MLCC ESR/ESL by physical footprint size (explicitly flagged in assumptions/missing_evidence). */
function estimateMlccParasitics(part: Body, capF: number): { esrOhm: number; eslH: number } {
  const bw = nmToMm(part.frame.maxXNm - part.frame.minXNm);
  const bh = nmToMm(part.frame.maxYNm - part.frame.minYNm);
  const len = Math.max(bw, bh);
  const eslH = len <= 1.4 ? 0.45e-9 : len <= 2.1 ? 0.65e-9 : len <= 3.0 ? 0.85e-9 : 1.15e-9;
  const esrOhm = capF >= 10e-6 ? 0.015 : capF >= 1e-6 ? 0.035 : capF >= 100e-9 ? 0.08 : 0.18;
  return { esrOhm, eslH };
}

/** IPC-2152 approximate outer-layer temperature rise (°C) for trace width (mm), copper (oz), current (A). */
export function estimateIpc2152TempRiseC(currentA: number, widthMm: number, copperOz: number, isInner: boolean): number {
  if (currentA <= 0 || widthMm <= 0 || copperOz <= 0) return 0;
  // IPC-2221/2152 cross-section in sq mil: A_mil2 = (width_mm / 0.0254) * (copperOz * 1.378)
  const areaMil2 = (widthMm / 0.0254) * (copperOz * 1.378);
  const k = isInner ? 0.024 : 0.048;
  // I = k * dT^0.44 * A^0.725  =>  dT = (I / (k * A^0.725))^(1 / 0.44)
  const denom = k * Math.pow(Math.max(1e-3, areaMil2), 0.725);
  const ratio = currentA / denom;
  return Math.min(250, Math.pow(Math.max(0, ratio), 1 / 0.44));
}

/** Hammerstad-Jensen microstrip characteristic impedance Z0 (ohms) with copper thickness correction. */
export function computeMicrostripZ0(wMm: number, hMm: number, er: number, tMm = 0.035): number {
  if (wMm <= 0 || hMm <= 0 || er <= 1) return 50;
  const we = wMm + (tMm / Math.PI) * (1 + Math.log((2 * hMm) / Math.max(1e-4, tMm)));
  const u = Math.max(1e-3, we / hMm);
  const a = 1 + (1 / 49) * Math.log((Math.pow(u, 4) + Math.pow(u / 52, 2)) / (Math.pow(u, 4) + 0.432))
    + (1 / 18.7) * Math.log(1 + Math.pow(u / 18.1, 3));
  const b = 0.564 * Math.pow((er - 0.9) / (er + 3), 0.053);
  const eEff = (er + 1) / 2 + ((er - 1) / 2) * Math.pow(1 + 10 / u, -a * b);
  const f1 = 6 + (2 * Math.PI - 6) * Math.exp(-Math.pow(30.666 / u, 0.7528));
  const z0 = (60 / Math.sqrt(eEff)) * Math.log(f1 / u + Math.sqrt(1 + Math.pow(2 / u, 2)));
  return Math.max(5, Math.min(300, z0));
}

/** Edge-coupled microstrip differential impedance Zdiff (ohms). */
export function computeDiffImpedance(wMm: number, gapMm: number, hMm: number, er: number, tMm = 0.035): number {
  const z0 = computeMicrostripZ0(wMm, hMm, er, tMm);
  const sOverH = Math.max(0.05, gapMm / Math.max(0.05, hMm));
  return Math.max(10, 2 * z0 * (1 - 0.48 * Math.exp(-0.96 * sOverH)));
}

function trackLengthMm(t: SceneTrack): number {
  return Math.hypot(nmToMm(t.b.xNm - t.a.xNm), nmToMm(t.b.yNm - t.a.yNm));
}

function ptDistMm(a: PointNm, b: PointNm): number {
  return Math.hypot(nmToMm(b.xNm - a.xNm), nmToMm(b.yNm - a.yNm));
}

/** Exact dense Gaussian elimination with partial pivoting for small DC resistor meshes (N <= 256). */
function solveLinearSystem(aIn: number[][], bIn: number[]): number[] | null {
  const n = bIn.length;
  if (n === 0) return [];
  const A = aIn.map((row) => row.slice());
  const b = bIn.slice();
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(A[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(A[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = r;
      }
    }
    if (maxVal < 1e-15) return null;
    if (pivot !== col) {
      [A[col], A[pivot]] = [A[pivot], A[col]];
      [b[col], b[pivot]] = [b[pivot], b[col]];
    }
    const diag = A[col][col];
    for (let r = col + 1; r < n; r++) {
      const f = A[r][col] / diag;
      if (Math.abs(f) < 1e-18) continue;
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = b[r];
    for (let c = r + 1; c < n; c++) sum -= A[r][c] * x[c];
    x[r] = sum / A[r][r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

/** Point-to-segment distance and parallel overlap projection for two 2D segments. */
function parallelOverlapInfo(t1: SceneTrack, t2: SceneTrack): { parallel: boolean; overlapMm: number; edgeGapMm: number; midMm: { x: number; y: number } } | null {
  const dx1 = nmToMm(t1.b.xNm - t1.a.xNm);
  const dy1 = nmToMm(t1.b.yNm - t1.a.yNm);
  const len1 = Math.hypot(dx1, dy1);
  const dx2 = nmToMm(t2.b.xNm - t2.a.xNm);
  const dy2 = nmToMm(t2.b.yNm - t2.a.yNm);
  const len2 = Math.hypot(dx2, dy2);
  if (len1 < 0.2 || len2 < 0.2) return null;
  const ux1 = dx1 / len1;
  const uy1 = dy1 / len1;
  const ux2 = dx2 / len2;
  const uy2 = dy2 / len2;
  const cos = Math.abs(ux1 * ux2 + uy1 * uy2);
  if (cos < 0.96) return null;
  const ax1 = nmToMm(t1.a.xNm);
  const ay1 = nmToMm(t1.a.yNm);
  const ax2 = nmToMm(t2.a.xNm);
  const ay2 = nmToMm(t2.a.yNm);
  const bx2 = nmToMm(t2.b.xNm);
  const by2 = nmToMm(t2.b.yNm);
  const p2a = (ax2 - ax1) * ux1 + (ay2 - ay1) * uy1;
  const p2b = (bx2 - ax1) * ux1 + (by2 - ay1) * uy1;
  const lo = Math.max(0, Math.min(p2a, p2b));
  const hi = Math.min(len1, Math.max(p2a, p2b));
  const overlapMm = hi - lo;
  if (overlapMm <= 0.1) return null;
  const midS = (lo + hi) / 2;
  const mx1 = ax1 + midS * ux1;
  const my1 = ay1 + midS * uy1;
  const perpDist = Math.abs((ax2 - ax1) * (-uy1) + (ay2 - ay1) * ux1);
  const edgeGapMm = perpDist - (nmToMm(t1.widthNm) + nmToMm(t2.widthNm)) / 2;
  const midX = (mx1 + (ax2 + bx2) / 2) / 2;
  const midY = (my1 + (ay2 + by2) / 2) / 2;
  return { parallel: true, overlapMm, edgeGapMm: Math.max(0, edgeGapMm), midMm: { x: r3(midX), y: r3(midY) } };
}

function autoDetectDiffPairs(scene: Scene, brief: PcbBrief | null, explicit?: DiffPairSimSpec[]): DiffPairSimSpec[] {
  const out: DiffPairSimSpec[] = [];
  const seen = new Set<string>();
  const add = (dp: DiffPairSimSpec) => {
    const key = `${dp.pos_net.toUpperCase()}|${dp.neg_net.toUpperCase()}`;
    if (seen.has(key) || !dp.pos_net || !dp.neg_net) return;
    seen.add(key);
    out.push(dp);
  };
  for (const dp of explicit ?? []) add(dp);

  // Brief net annotations
  const allNets = new Set<string>();
  for (const t of scene.tracks ?? []) if (t.net) allNets.add(t.net);
  for (const p of scene.parts) for (const pin of p.pins) if (pin.net) allNets.add(pin.net);
  if (brief) {
    for (const n of brief.nets ?? []) if (n.name) allNets.add(n.name);
  }
  const upperMap = new Map<string, string>();
  for (const n of allNets) upperMap.set(n.toUpperCase(), n);

  const pairPatterns: Array<[RegExp, (m: RegExpMatchArray) => string, number]> = [
    [/^(.+?)[_-]?DP$/i, (m) => `${m[1]}_DM`, 90],
    [/^(.+?)DP$/i, (m) => `${m[1]}DM`, 90],
    [/^(.+?)[_-]?D\+$/i, (m) => `${m[1]}D-`, 90],
    [/^(.+?)[_-]P$/i, (m) => `${m[1]}_N`, 100],
    [/^(.+?)\+$/i, (m) => `${m[1]}-`, 100],
    [/^CAN[_-]?H$/i, () => 'CAN_L', 120],
    [/^CANH$/i, () => 'CANL', 120],
  ];

  for (const net of allNets) {
    for (const [re, makeNeg, defaultZ] of pairPatterns) {
      const m = net.match(re);
      if (!m) continue;
      const candNeg = makeNeg(m);
      const exactNeg =
        upperMap.get(candNeg.toUpperCase()) ??
        upperMap.get(candNeg.replace(/_/g, '').toUpperCase());
      if (exactNeg && exactNeg !== net) {
        add({
          name: net.replace(/[_-]?(?:DP|P|\+|H)$/i, ''),
          pos_net: net,
          neg_net: exactNeg,
          target_zdiff_ohm: /USB/i.test(net) ? 90 : defaultZ,
          max_skew_mm: /USB/i.test(net) ? 1.5 : 0.5,
        });
        break;
      }
    }
  }
  return out;
}

/**
 * Pure deterministic post-layout PCB simulation runner operating on a captured `Scene`.
 * Invokes pure safe-Rust `eda-core-cli` (`SIPI_AUDIT` and `MNA_SIM`) whenever available.
 */
export async function runPcbSimulationOnScene(
  scene: Scene,
  opts: PcbSimulateOptions = {},
): Promise<PcbSimReport> {
  const started = Date.now();
  const brief = opts.workspaceDir ? readPcbBrief(opts.workspaceDir) : null;
  const constraints: PcbConstraints | null = opts.workspaceDir ? readPcbConstraints(opts.workspaceDir) : null;

  const copperLayerCount = Math.max(2, scene.copperLayers?.length ?? 2);
  const autoPreset: JlcpcbStackupPresetName =
    opts.stackup_preset ??
    (copperLayerCount >= 6 ? 'jlc_6l_3313' : copperLayerCount >= 4 ? 'jlc_4l_7628' : 'jlc_2l_16');
  const stackup = STACKUP_TABLE[autoPreset] ?? STACKUP_TABLE.jlc_2l_16;
  const outerOz = Math.max(0.5, Math.min(6, opts.copper_weight_oz ?? 1));
  const innerOz = copperLayerCount >= 4 ? stackup.innerCopperOz || 0.5 : 0;
  const ambientC = Number.isFinite(opts.ambient_temp_c) ? Number(opts.ambient_temp_c) : 25;
  const hasDedicatedGndPlane = (scene.copperLayers ?? []).some((l) => isDedicatedGndPlaneLayer(scene, l));

  const requestedSuites: PcbSimSuiteName[] =
    Array.isArray(opts.analyses) && opts.analyses.length > 0
      ? [...new Set(opts.analyses)]
      : ['dc_ir_drop', 'impedance_crosstalk', 'si_pi_geometry', 'pdn_ac', 'signal_channel', 'thermal'];

  const tracks = scene.tracks ?? [];
  const vias = extractViasFromScene(scene);
  const findings: PcbSimFinding[] = [];
  const assumptions: string[] = [];
  const missingEvidence = new Set<string>();
  const scopeLimitations = [
    'DC/AC/瞬态后仿真基于实板提取的线宽/线长/过孔集中与分布 RLC 线性寄生模型，不包含非线性开关饱和、大信号压摆率钳位或全波 3D 电磁场辐射效应。',
    '嘉立创标准叠层介质参数按官方预设估算（未测实际板厂压合切片时存在约 ±8%~10% 阻抗公差）。',
  ];
  let seq = 0;
  const addFinding = (f: Omit<PcbSimFinding, 'id'>) => {
    seq++;
    findings.push({ id: `SIM-${String(seq).padStart(3, '0')}`, ...f });
  };

  const summaryMetrics: PcbSimReport['summary_metrics'] = {};

  // Index tracks & vias by net
  const tracksByNet = new Map<string, SceneTrack[]>();
  for (const t of tracks) {
    if (!t.net) continue;
    const arr = tracksByNet.get(t.net) ?? [];
    arr.push(t);
    tracksByNet.set(t.net, arr);
  }
  const viasByNet = new Map<string, SceneVia[]>();
  for (const v of vias) {
    if (!v.net) continue;
    const arr = viasByNet.get(v.net) ?? [];
    arr.push(v);
    viasByNet.set(v.net, arr);
  }

  // Index pcb-brief.yaml net metadata (`current_ma`, `signal_class`) for accurate PDN load modeling
  const briefNetByUpper = new Map<string, NonNullable<PcbBrief['nets']>[number]>();
  for (const bn of brief?.nets ?? []) {
    if (bn.name?.trim()) briefNetByUpper.set(bn.name.trim().toUpperCase(), bn);
  }

  // Collect power rails (excluding high-impedance sense/control nets unless explicitly passed in power_loads)
  const powerLoadMap = new Map<string, PowerLoadSpec>();
  for (const pl of opts.power_loads ?? []) {
    if (pl.net?.trim()) powerLoadMap.set(pl.net.trim().toUpperCase(), pl);
  }
  const powerNets = new Set<string>();
  for (const pl of opts.power_loads ?? []) if (pl.net?.trim()) powerNets.add(pl.net.trim());
  for (const net of tracksByNet.keys()) {
    const bn = briefNetByUpper.get(net.toUpperCase());
    if (isPowerNet(net) || (bn?.signal_class === 'power_rail' && !isHighZSenseControlNet(net))) {
      powerNets.add(net);
    }
  }
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (isPowerNet(pin.net)) powerNets.add(pin.net);
    }
  }

  // =========================================================================
  // Suite 1: Real-Copper DC IR-Drop & IPC-2152 Trace Temperature Rise
  // =========================================================================
  if (requestedSuites.includes('dc_ir_drop')) {
    const dcRows: NonNullable<PcbSimReport['summary_metrics']['dc_ir_drop']> = [];
    const rhoOhmMm = 1.724e-5 * (1 + 0.00393 * (ambientC - 20)); // Ohm*mm
    for (const net of [...powerNets].slice(0, 12)) {
      const netTracks = tracksByNet.get(net) ?? [];
      const netVias = viasByNet.get(net) ?? [];
      if (netTracks.length === 0) continue;

      const userLoad = powerLoadMap.get(net.toUpperCase());
      const briefNet = briefNetByUpper.get(net.toUpperCase());
      const briefCurrentMa =
        typeof briefNet?.current_ma === 'number' && Number.isFinite(briefNet.current_ma) && briefNet.current_ma > 0
          ? briefNet.current_ma
          : undefined;
      if (!userLoad && isHighZSenseControlNet(net)) {
        // Never apply default 0.5A/0.3A PDN load assumptions to high-Z sense/control nets (e.g. VBAT_SENSE)
        continue;
      }
      const currentA =
        userLoad?.current_a ??
        (briefCurrentMa !== undefined
          ? r3(briefCurrentMa / 1000)
          : /VBUS|VIN|5V|12V|24V|VBAT/i.test(net)
            ? 0.5
            : 0.3);
      if (!userLoad && briefCurrentMa !== undefined) {
        assumptions.push(`电源网 ${net} 按 pcb-brief.yaml 声明电流 ${briefCurrentMa} mA (${currentA} A) 执行压降与温升筛查`);
      } else if (!userLoad) {
        assumptions.push(`电源网 ${net} 未指定负载电流，按默认名义电流 ${currentA} A 执行压降与温升筛查`);
        missingEvidence.add(`power_load_current:${net}`);
      }
      const nominalV = userLoad?.voltage_v ?? inferNominalVoltage(net);
      const maxDropPct = userLoad?.max_drop_pct ?? 5.0;

      // Build exact resistor mesh from snapped track endpoints + via connections
      const snapKey = (xNm: number, yNm: number, layer: number) =>
        `${Math.round(xNm / 100_000)},${Math.round(yNm / 100_000)},${layer}`;
      const nodeIdx = new Map<string, number>();
      const nodeCoord: Array<{ xMm: number; yMm: number; layer: number }> = [];
      const getNode = (xNm: number, yNm: number, layer: number) => {
        const k = snapKey(xNm, yNm, layer);
        let idx = nodeIdx.get(k);
        if (idx === undefined) {
          idx = nodeCoord.length;
          nodeIdx.set(k, idx);
          nodeCoord.push({ xMm: nmToMm(xNm), yMm: nmToMm(yNm), layer });
        }
        return idx;
      };

      const edges: Array<{ u: number; v: number; rOhm: number; widthMm: number; isInner: boolean; midMm: { x: number; y: number } }> = [];
      for (const tr of netTracks) {
        const lenMm = Math.max(0.05, trackLengthMm(tr));
        const wMm = Math.max(0.08, nmToMm(tr.widthNm));
        const isInner = tr.layer >= 15;
        const oz = isInner ? innerOz || 0.5 : outerOz;
        const tMm = oz * 0.035;
        const rOhm = Math.max(1e-4, (rhoOhmMm * lenMm) / (wMm * tMm));
        const u = getNode(tr.a.xNm, tr.a.yNm, tr.layer);
        const v = getNode(tr.b.xNm, tr.b.yNm, tr.layer);
        if (u !== v) {
          edges.push({
            u,
            v,
            rOhm,
            widthMm: wMm,
            isInner,
            midMm: { x: r3(nmToMm((tr.a.xNm + tr.b.xNm) / 2)), y: r3(nmToMm((tr.a.yNm + tr.b.yNm) / 2)) },
          });
        }
      }
      // Connect layers at vias
      const layersPresent = [...new Set(netTracks.map((t) => t.layer))];
      for (const via of netVias) {
        const dHoleMm = Math.max(0.15, nmToMm(via.holeNm));
        const rVia = Math.max(5e-4, (rhoOhmMm * stackup.boardThicknessMm) / (Math.PI * dHoleMm * 0.02));
        // Find nearest track nodes within 0.35mm on each layer
        const touching: number[] = [];
        for (const lyr of layersPresent) {
          let bestIdx = -1;
          let bestD = 0.35;
          const vx = nmToMm(via.xNm);
          const vy = nmToMm(via.yNm);
          for (let i = 0; i < nodeCoord.length; i++) {
            if (nodeCoord[i].layer !== lyr) continue;
            const d = Math.hypot(nodeCoord[i].xMm - vx, nodeCoord[i].yMm - vy);
            if (d < bestD) {
              bestD = d;
              bestIdx = i;
            }
          }
          if (bestIdx >= 0) touching.push(bestIdx);
        }
        for (let i = 0; i + 1 < touching.length; i++) {
          edges.push({
            u: touching[i],
            v: touching[i + 1],
            rOhm: rVia,
            widthMm: dHoleMm,
            isInner: false,
            midMm: { x: r3(nmToMm(via.xNm)), y: r3(nmToMm(via.yNm)) },
          });
        }
      }

      // Identify source & sink nodes among pads on this net
      const padNodes: Array<{ ref: string; pin: string; idx: number; isSource: boolean }> = [];
      for (const part of scene.parts) {
        if (part.addIntoBom === false) continue;
        for (const pin of part.pins) {
          if (pin.net !== net) continue;
          const px = nmToMm(pin.xNm);
          const py = nmToMm(pin.yNm);
          let bestIdx = -1;
          let bestD = 0.8;
          for (let i = 0; i < nodeCoord.length; i++) {
            if (pin.layer !== 12 && nodeCoord[i].layer !== pin.layer) continue;
            const d = Math.hypot(nodeCoord[i].xMm - px, nodeCoord[i].yMm - py);
            if (d < bestD) {
              bestD = d;
              bestIdx = i;
            }
          }
          if (bestIdx >= 0) {
            const isSrc =
              (userLoad?.source_ref && part.ref.toUpperCase() === userLoad.source_ref.toUpperCase()) ||
              /^(?:J|BT|CN|P)\d/i.test(part.ref) ||
              (POWER_IC_NAME_RE.test(part.name ?? '') && /^(?:U|Q)\d/i.test(part.ref));
            padNodes.push({ ref: part.ref, pin: pin.number, idx: bestIdx, isSource: Boolean(isSrc) });
          }
        }
      }

      const srcNode = (padNodes.find((p) => p.isSource) ?? padNodes[0])?.idx ?? 0;
      const sinks = padNodes.filter((p) => p.idx !== srcNode && /^(?:U|IC|Q|DS|M)\d/i.test(p.ref));
      const sinkIndices = sinks.length > 0 ? [...new Set(sinks.map((s) => s.idx))] : padNodes.filter((p) => p.idx !== srcNode).map((p) => p.idx);

      let maxDropV = 0;
      let peakTempRiseC = 0;
      let worstEdge: (typeof edges)[number] | null = null;
      const bottleneckWidthMm = Math.min(...netTracks.map((t) => nmToMm(t.widthNm)));

      if (nodeCoord.length >= 2 && nodeCoord.length <= 220 && edges.length > 0 && sinkIndices.length > 0) {
        // Conductance matrix G * V = I with srcNode grounded as reference (solving for ΔV directly!)
        const idxMap = new Map<number, number>();
        for (let i = 0; i < nodeCoord.length; i++) {
          if (i !== srcNode) idxMap.set(i, idxMap.size);
        }
        const m = idxMap.size;
        const G: number[][] = Array.from({ length: m }, () => new Array<number>(m).fill(0));
        const Ivec = new Array<number>(m).fill(0);
        for (const e of edges) {
          const g = 1 / e.rOhm;
          const ui = idxMap.get(e.u);
          const vi = idxMap.get(e.v);
          if (ui !== undefined) G[ui][ui] += g;
          if (vi !== undefined) G[vi][vi] += g;
          if (ui !== undefined && vi !== undefined) {
            G[ui][vi] -= g;
            G[vi][ui] -= g;
          }
        }
        // Small gmin stabilization for disconnected islands
        for (let i = 0; i < m; i++) G[i][i] += 1e-9;
        const perSinkI = currentA / sinkIndices.length;
        for (const sIdx of sinkIndices) {
          const si = idxMap.get(sIdx);
          if (si !== undefined) Ivec[si] += perSinkI;
        }
        const sol = solveLinearSystem(G, Ivec);
        if (sol) {
          const dropAt = (nIdx: number) => (nIdx === srcNode ? 0 : Math.abs(sol[idxMap.get(nIdx)!] ?? 0));
          for (const sIdx of sinkIndices) {
            const d = dropAt(sIdx);
            if (d < 50 && d > maxDropV) maxDropV = d; // ignore disconnected gmin nodes
          }
          for (const e of edges) {
            const du = dropAt(e.u);
            const dv = dropAt(e.v);
            if (du >= 50 || dv >= 50) continue;
            const iEdge = Math.abs(du - dv) / e.rOhm;
            const dt = estimateIpc2152TempRiseC(iEdge, e.widthMm, e.isInner ? innerOz || 0.5 : outerOz, e.isInner);
            if (dt > peakTempRiseC) {
              peakTempRiseC = dt;
              worstEdge = e;
            }
          }
        }
      } else {
        // Fallback series estimate on large/unlinked nets
        const totalLen = netTracks.reduce((acc, t) => acc + trackLengthMm(t), 0);
        const effLen = totalLen / Math.max(1, Math.min(4, sinkIndices.length || 1));
        const rEst = (rhoOhmMm * effLen) / (Math.max(0.1, bottleneckWidthMm) * outerOz * 0.035);
        maxDropV = currentA * rEst;
        peakTempRiseC = estimateIpc2152TempRiseC(currentA, bottleneckWidthMm, outerOz, false);
        worstEdge = edges.sort((a, b) => a.widthMm - b.widthMm)[0] ?? null;
      }

      const maxDropMv = r2(maxDropV * 1000);
      const maxDropPctActual = r2((maxDropV / Math.max(0.5, nominalV)) * 100);
      const peakDt = r2(peakTempRiseC);
      const isBlocker = maxDropPctActual > maxDropPct || peakDt > 40;
      const isWarn = !isBlocker && (maxDropPctActual > maxDropPct * 0.6 || peakDt > 20);
      const status: SiPiAuditVerdict = isBlocker ? 'Fail' : 'Pass';

      dcRows.push({
        net,
        assumed_current_a: currentA,
        nominal_v: nominalV,
        max_drop_mv: maxDropMv,
        max_drop_pct: maxDropPctActual,
        peak_temp_rise_c: peakDt,
        bottleneck_width_mm: r3(bottleneckWidthMm),
        status,
      });

      if (isBlocker || isWarn) {
        addFinding({
          suite: 'dc_ir_drop',
          rule_id: peakDt > 20 ? 'SIM_DC_TEMP_RISE' : 'SIM_DC_IR_DROP',
          status,
          severity: isBlocker ? 'blocker' : 'warn',
          title: `电源网 ${net} 实板直流压降/温升偏高`,
          detail: `在 ${currentA}A 负载下，实板铜皮最大压降 ${maxDropMv}mV (${maxDropPctActual}%)，最窄线宽 ${r3(bottleneckWidthMm)}mm 估算温升 ΔT=${peakDt}°C`,
          observed: `ΔV=${maxDropMv}mV (${maxDropPctActual}%), ΔT=${peakDt}°C`,
          limit: `ΔV≤${maxDropPct}%, ΔT≤20°C(阻断40°C)`,
          nets: [net],
          refs: [...new Set(padNodes.map((p) => p.ref))].slice(0, 6),
          ...(worstEdge ? { location_mm: worstEdge.midMm } : {}),
          repair_hint: 'live_micro',
        });
      }
    }
    summaryMetrics.dc_ir_drop = dcRows;
  }

  // =========================================================================
  // Suite 2: Stackup Impedance & Parallel Adjacent-Trace Crosstalk
  // =========================================================================
  const diffPairs = autoDetectDiffPairs(scene, brief, opts.diff_pairs);
  if (requestedSuites.includes('impedance_crosstalk')) {
    const impRows: NonNullable<PcbSimReport['summary_metrics']['impedance']> = [];
    const tOuterMm = outerOz * 0.035;

    // Differential pair Zdiff check
    for (const dp of diffPairs) {
      const posT = tracksByNet.get(dp.pos_net) ?? [];
      const negT = tracksByNet.get(dp.neg_net) ?? [];
      if (posT.length === 0 || negT.length === 0) continue;
      const wAvg =
        [...posT, ...negT].reduce((acc, t) => acc + nmToMm(t.widthNm), 0) / (posT.length + negT.length);
      let gapWeighted = 0;
      let gapWeight = 0;
      for (const a of posT) {
        for (const b of negT) {
          if (a.layer !== b.layer) continue;
          const ov = parallelOverlapInfo(a, b);
          if (ov && ov.edgeGapMm <= 1.2) {
            gapWeighted += ov.edgeGapMm * ov.overlapMm;
            gapWeight += ov.overlapMm;
          }
        }
      }
      const gapMm = gapWeight > 0 ? gapWeighted / gapWeight : 0.2;
      const zDiff = r2(computeDiffImpedance(wAvg, gapMm, stackup.dielectricHMm, stackup.er, tOuterMm));
      const target = dp.target_zdiff_ohm ?? 90;
      const errPct = (Math.abs(zDiff - target) / target) * 100;
      const isFail = copperLayerCount >= 4 && errPct > 20;
      const isWarn = errPct > 12;
      impRows.push({
        net: `${dp.pos_net}/${dp.neg_net}`,
        kind: 'diff',
        width_mm: r3(wAvg),
        gap_mm: r3(gapMm),
        z_ohm: zDiff,
        target_ohm: target,
        status: isFail ? 'Fail' : 'Pass',
      });
      if (isFail || isWarn) {
        addFinding({
          suite: 'impedance_crosstalk',
          rule_id: 'SIM_DIFF_IMPEDANCE',
          status: isFail ? 'Fail' : 'Pass',
          severity: isFail ? 'blocker' : 'warn',
          title: `差分对 ${dp.pos_net}/${dp.neg_net} 特征阻抗偏离目标值`,
          detail: `基于 ${stackup.preset} 叠层(H=${stackup.dielectricHMm}mm, Er=${stackup.er})，实测线宽 ${r3(wAvg)}mm / 间距 ${r3(gapMm)}mm，估算 Zdiff=${zDiff}Ω vs 目标 ${target}Ω（偏差 ${r2(errPct)}%）`,
          observed: `${zDiff}Ω`,
          limit: `${target}Ω ±10%`,
          nets: [dp.pos_net, dp.neg_net],
          refs: [],
          repair_hint: copperLayerCount <= 2 ? 'none' : 'live_micro',
        });
      }
    }

    // Single-ended impedance on RF/50-ohm/critical nets
    const criticalSet = new Set<string>(opts.critical_nets ?? []);
    for (const net of tracksByNet.keys()) {
      if (/(?:^rf|_rf|ant|50r|50ohm|clk_out|mclk)/i.test(net)) criticalSet.add(net);
    }
    for (const net of criticalSet) {
      const nTracks = tracksByNet.get(net) ?? [];
      if (nTracks.length === 0) continue;
      const wAvg = nTracks.reduce((acc, t) => acc + nmToMm(t.widthNm), 0) / nTracks.length;
      const z0 = r2(computeMicrostripZ0(wAvg, stackup.dielectricHMm, stackup.er, tOuterMm));
      impRows.push({
        net,
        kind: 'single',
        width_mm: r3(wAvg),
        z_ohm: z0,
        target_ohm: 50,
        status: 'Pass',
      });
    }
    summaryMetrics.impedance = impRows;

    // Same-layer parallel crosstalk screener
    const tracksByLayer = new Map<number, SceneTrack[]>();
    for (const t of tracks) {
      if (!t.net || isGndNet(t.net) || isPowerNet(t.net)) continue;
      const arr = tracksByLayer.get(t.layer) ?? [];
      arr.push(t);
      tracksByLayer.set(t.layer, arr);
    }
    const diffPairSet = new Set(diffPairs.flatMap((dp) => [`${dp.pos_net}|${dp.neg_net}`, `${dp.neg_net}|${dp.pos_net}`]));
    const pairCoupling = new Map<string, { netA: string; netB: string; layer: number; totalOverlapMm: number; minGapMm: number; midMm: { x: number; y: number } }>();
    for (const [layer, list] of tracksByLayer.entries()) {
      const cap = Math.min(list.length, 450);
      for (let i = 0; i < cap; i++) {
        const a = list[i];
        for (let j = i + 1; j < cap; j++) {
          const b = list[j];
          if (a.net === b.net) continue;
          if (diffPairSet.has(`${a.net}|${b.net}`)) continue;
          const interesting =
            (HS_AGGRESSOR_RE.test(a.net) && VICTIM_RE.test(b.net)) ||
            (HS_AGGRESSOR_RE.test(b.net) && VICTIM_RE.test(a.net)) ||
            (HS_AGGRESSOR_RE.test(a.net) && HS_AGGRESSOR_RE.test(b.net));
          if (!interesting) continue;
          const ov = parallelOverlapInfo(a, b);
          if (!ov || ov.edgeGapMm > 0.65) continue;
          const key = a.net < b.net ? `${layer}:${a.net}|${b.net}` : `${layer}:${b.net}|${a.net}`;
          const prev = pairCoupling.get(key);
          if (!prev) {
            pairCoupling.set(key, {
              netA: a.net,
              netB: b.net,
              layer,
              totalOverlapMm: ov.overlapMm,
              minGapMm: ov.edgeGapMm,
              midMm: ov.midMm,
            });
          } else {
            prev.totalOverlapMm += ov.overlapMm;
            if (ov.edgeGapMm < prev.minGapMm) {
              prev.minGapMm = ov.edgeGapMm;
              prev.midMm = ov.midMm;
            }
          }
        }
      }
    }
    for (const c of pairCoupling.values()) {
      if (c.totalOverlapMm < 4.0) continue;
      const ratio = c.minGapMm / Math.max(0.1, stackup.dielectricHMm);
      const nextPct = r2(Math.min(35, (100 / (4 * (1 + ratio * ratio))) * Math.min(1, c.totalOverlapMm / 15)));
      if (nextPct >= 8.0) {
        const isBlocker = nextPct >= 15.0 && c.totalOverlapMm >= 12.0;
        addFinding({
          suite: 'impedance_crosstalk',
          rule_id: 'SIM_PARALLEL_CROSSTALK',
          status: isBlocker ? 'Fail' : 'Pass',
          severity: isBlocker ? 'blocker' : 'warn',
          title: `高速/敏感网络并行串扰风险 (${c.netA} ↔ ${c.netB})`,
          detail: `Layer ${c.layer} 上长距离并行 ${r2(c.totalOverlapMm)}mm，最小边沿距 ${r3(c.minGapMm)}mm，估算近端串扰 NEXT ≈ ${nextPct}%（建议拉开 ≥3W 或插地屏蔽）`,
          observed: `NEXT≈${nextPct}%, L=${r2(c.totalOverlapMm)}mm, S=${r3(c.minGapMm)}mm`,
          limit: 'NEXT < 8% (阻断 ≥15%)',
          nets: [c.netA, c.netB],
          refs: [],
          location_mm: c.midMm,
          repair_hint: 'live_micro',
        });
      }
    }
  }

  // =========================================================================
  // Suite 3: Rust `eda_core::si_pi_audit` (R2, R3, R4, R5, R7, R8)
  // =========================================================================
  if (requestedSuites.includes('si_pi_geometry')) {
    const partByRef = new Map<string, Body>(scene.parts.map((p) => [p.ref.toUpperCase(), p]));
    const gndVias = vias.filter((v) => isGndNet(v.net));

    // R2: Decoupling closed-loop area on verified IC <-> Cap bindings
    const decoupleList =
      scene.decoupling && scene.decoupling.length > 0
        ? scene.decoupling
        : (brief?.decoupling_and_peripherals ?? [])
            .filter((d) => /^C\d/i.test(d.ref) && d.target_ic && d.net)
            .map((d) => ({ ref: d.ref, targetIc: d.target_ic, targetPin: d.target_pin ?? '', net: d.net }));

    for (const dec of decoupleList.slice(0, 12)) {
      const ic = partByRef.get(dec.targetIc.toUpperCase());
      const cap = partByRef.get(dec.ref.toUpperCase());
      if (!ic || !cap || cap.addIntoBom === false) continue;
      const icPwrPin =
        ic.pins.find((p) => dec.targetPin && p.number === dec.targetPin) ??
        ic.pins.find((p) => p.net.toUpperCase() === dec.net.toUpperCase());
      const icGndPin = ic.pins.find((p) => isGndNet(p.net));
      const capPwrPin = cap.pins.find((p) => p.net.toUpperCase() === dec.net.toUpperCase());
      const capGndPin = cap.pins.find((p) => isGndNet(p.net));
      if (!icPwrPin || !icGndPin || !capPwrPin || !capGndPin) continue;

      const zLayer = (l: number) => (l === 2 ? Math.round(stackup.boardThicknessMm * 1e6) : 0);
      const r2Res = await runSiPiAuditWithRustWorker(
        {
          mode: 'DECOUPLE_LOOP',
          ruleId: `R2_${ic.ref}_${cap.ref}`,
          icRef: ic.ref,
          capRef: cap.ref,
          maxLoopAreaMm2: copperLayerCount >= 4 ? 18.0 : 35.0,
          hasReferencePlaneGeometry: hasDedicatedGndPlane || (scene.pours ?? []).some((p) => isGndNet(p.net)),
          hasContinuousReturnCopper: hasDedicatedGndPlane || gndVias.length > 0 || (scene.pours ?? []).some((p) => isGndNet(p.net)),
          loopVertices: [
            { xNm: icPwrPin.xNm, yNm: icPwrPin.yNm, zNm: zLayer(ic.layer) },
            { xNm: capPwrPin.xNm, yNm: capPwrPin.yNm, zNm: zLayer(cap.layer) },
            { xNm: capGndPin.xNm, yNm: capGndPin.yNm, zNm: zLayer(cap.layer) },
            { xNm: icGndPin.xNm, yNm: icGndPin.yNm, zNm: zLayer(ic.layer) },
          ],
        },
        { binPath: opts.binPath },
      );
      if (r2Res.ok && r2Res.status === 'Fail') {
        addFinding({
          suite: 'si_pi_geometry',
          rule_id: r2Res.ruleId,
          status: r2Res.status,
          severity: 'warn',
          title: `退耦电容 ${cap.ref} ↔ ${ic.ref} 闭环回路面积偏大`,
          detail: r2Res.witness,
          observed: r2Res.observedHi != null ? `${r2(r2Res.observedHi)} mm²` : undefined,
          limit: r2Res.limit != null ? `≤ ${r2Res.limit} mm²` : undefined,
          nets: [dec.net],
          refs: [ic.ref, cap.ref],
          location_mm: { x: r3(nmToMm(cap.xNm)), y: r3(nmToMm(cap.yNm)) },
          repair_hint: 'sandbox_repack',
        });
      }
    }

    // R3: Differential pair length matching & parallel coupling via Rust
    for (const dp of diffPairs) {
      const posT = tracksByNet.get(dp.pos_net) ?? [];
      const negT = tracksByNet.get(dp.neg_net) ?? [];
      if (posT.length === 0 || negT.length === 0) continue;
      const refPlaneId = hasDedicatedGndPlane ? 15 : 2;
      const r3Res = await runSiPiAuditWithRustWorker(
        {
          mode: 'DIFF_PAIR',
          ruleId: `R3_${dp.name ?? dp.pos_net}`,
          pairName: dp.name ?? `${dp.pos_net}/${dp.neg_net}`,
          maxSkewMm: dp.max_skew_mm ?? 1.0,
          minEdgeGapMm: 0.1,
          maxEdgeGapMm: 0.8,
          minParallelRatio: dp.min_parallel_ratio ?? 0.65,
          cosAngleMin: 0.92,
          maxUncoupledSpanMm: 5.0,
          posSegments: posT.map((t) => ({ a: t.a, b: t.b, layer: t.layer, widthNm: t.widthNm, refPlaneId })),
          negSegments: negT.map((t) => ({ a: t.a, b: t.b, layer: t.layer, widthNm: t.widthNm, refPlaneId })),
          posVias: (viasByNet.get(dp.pos_net) ?? []).map((v) => ({
            center: { xNm: v.xNm, yNm: v.yNm },
            layers: [1, 2],
            heightNm: Math.round(stackup.boardThicknessMm * 1e6),
          })),
          negVias: (viasByNet.get(dp.neg_net) ?? []).map((v) => ({
            center: { xNm: v.xNm, yNm: v.yNm },
            layers: [1, 2],
            heightNm: Math.round(stackup.boardThicknessMm * 1e6),
          })),
        },
        { binPath: opts.binPath },
      );
      if (r3Res.ok && r3Res.status === 'Fail') {
        const deltaMm = r3Res.metrics.delta_len_mm ?? '?';
        const ratio = r3Res.metrics.parallel_ratio ?? '?';
        addFinding({
          suite: 'si_pi_geometry',
          rule_id: r3Res.ruleId,
          status: 'Fail',
          severity: 'warn',
          title: `差分对 ${dp.pos_net}/${dp.neg_net} 等长或耦合平行度未达标`,
          detail: `${r3Res.witness}（ΔL=${deltaMm}mm, 耦合率=${ratio}）`,
          observed: `ΔL=${deltaMm}mm, ratio=${ratio}`,
          limit: `ΔL≤${dp.max_skew_mm ?? 1.0}mm`,
          nets: [dp.pos_net, dp.neg_net],
          refs: [],
          repair_hint: 'live_micro',
        });
      }
    }

    // R4: Crystal keepout intrusion via Rust
    const crystals = scene.parts.filter(
      (p) =>
        p.addIntoBom !== false &&
        (CRYSTAL_REF_RE.test(p.ref) || p.pins.some((pin) => CRYSTAL_NET_RE.test(pin.net))),
    );
    for (const xtal of crystals.slice(0, 4)) {
      const xtalNets = new Set(xtal.pins.map((p) => p.net).filter((n) => n && !isGndNet(n)));
      const sensPts: PointNm[] = [
        { xNm: xtal.xNm, yNm: xtal.yNm },
        ...xtal.pins.filter((p) => !isGndNet(p.net)).map((p) => ({ xNm: p.xNm, yNm: p.yNm })),
      ];
      const foreign = tracks.filter((t) => t.layer === xtal.layer && t.net && !isGndNet(t.net) && !xtalNets.has(t.net));
      const r4Res = await runSiPiAuditWithRustWorker(
        {
          mode: 'CRYSTAL_GUARD',
          ruleId: `R4_${xtal.ref}`,
          crystalRef: xtal.ref,
          sensitiveLayer: xtal.layer,
          keepoutClearanceMm: 0.4,
          requireClosedGuardRing: false,
          sensitivePoints: sensPts,
          foreignSegments: foreign.map((t) => ({
            id: t.id,
            net: t.net,
            layer: t.layer,
            a: t.a,
            b: t.b,
            widthNm: t.widthNm,
          })),
        },
        { binPath: opts.binPath },
      );
      if (r4Res.ok && r4Res.status === 'Fail') {
        addFinding({
          suite: 'si_pi_geometry',
          rule_id: r4Res.ruleId,
          status: 'Fail',
          severity: 'blocker',
          title: `晶振 ${xtal.ref} 敏感区遭外部信号走线入侵`,
          detail: r4Res.witness,
          observed: r4Res.observedLo != null ? `${r3(r4Res.observedLo)} mm` : undefined,
          limit: '≥ 0.40 mm',
          nets: [...xtalNets],
          refs: [xtal.ref],
          location_mm: { x: r3(nmToMm(xtal.xNm)), y: r3(nmToMm(xtal.yNm)) },
          repair_hint: 'live_micro',
        });
      }
    }

    // R5: Bipartite decoupling cap proximity coverage for multi-pin ICs (>=8 pins)
    const demandSlots: Array<{
      slotId: string;
      railNet: string;
      returnNet: string;
      anchorPt: PointNm;
      minValue: number;
      maxValue: number;
      maxDistanceMm: number;
    }> = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false || part.pins.length < 8 || !/^(?:U|IC)\d/i.test(part.ref)) continue;
      const seenRails = new Set<string>();
      for (const pin of part.pins) {
        if (!isPowerNet(pin.net) || seenRails.has(pin.net.toUpperCase())) continue;
        seenRails.add(pin.net.toUpperCase());
        demandSlots.push({
          slotId: `${part.ref}.${pin.number}(${pin.net})`,
          railNet: pin.net,
          returnNet: 'GND',
          anchorPt: { xNm: pin.xNm, yNm: pin.yNm },
          minValue: 10e-9,
          maxValue: 47e-6,
          maxDistanceMm: 8.0,
        });
      }
    }
    if (demandSlots.length > 0) {
      const installedCaps = scene.parts
        .filter((p) => /^C\d/i.test(p.ref) && p.pins.length >= 2)
        .map((c) => {
          const n0 = c.pins[0]?.net ?? '';
          const n1 = c.pins[1]?.net ?? '';
          return {
            refDes: c.ref,
            netA: isGndNet(n0) ? 'GND' : n0,
            netB: isGndNet(n1) ? 'GND' : n1,
            center: { xNm: c.xNm, yNm: c.yNm },
            value: parseCapacitanceFarads(c.name) ?? 100e-9,
            dnp: c.addIntoBom === false,
            shareCapacity: 2,
          };
        });
      const r5Res = await runSiPiAuditWithRustWorker(
        {
          mode: 'MISSING_COMP',
          ruleId: 'R5_IC_DECOUPLING_COVERAGE',
          slots: demandSlots,
          installed: installedCaps,
        },
        { binPath: opts.binPath },
      );
      if (r5Res.ok && r5Res.status === 'Fail') {
        const unsat = (r5Res.metrics.unsatisfied_slots ?? '').split(',').filter(Boolean);
        addFinding({
          suite: 'si_pi_geometry',
          rule_id: r5Res.ruleId,
          status: 'Fail',
          severity: 'warn',
          title: `有 ${unsat.length} 处 IC 电源引脚缺少近距有效退耦电容（≤8mm）`,
          detail: `未覆盖引脚槽位：${unsat.slice(0, 6).join('、')}（${r5Res.witness}）`,
          nets: [...new Set(demandSlots.map((s) => s.railNet))],
          refs: unsat.map((s) => s.split('.')[0]).slice(0, 6),
          repair_hint: 'sandbox_repack',
        });
      }
    }

    // R7: Dedicated reference plane return-path check on 4L+ boards
    if (hasDedicatedGndPlane) {
      const hsTraces = tracks.filter((t) => HS_AGGRESSOR_RE.test(t.net) && !isGndNet(t.net) && !isPowerNet(t.net));
      if (hsTraces.length > 0) {
        const voids = (scene.obstacles ?? [])
          .filter((o) => o.type === 'BoardVoid' || o.type === 'Hole')
          .map((o) => o.bounds);
        const hsTransitions = vias
          .filter((v) => HS_AGGRESSOR_RE.test(v.net))
          .slice(0, 20)
          .map((v) => ({
            id: v.id,
            center: { xNm: v.xNm, yNm: v.yNm },
            fromLayer: 1,
            toLayer: 2,
            viaStubMm: null,
          }));
        const r7Res = await runSiPiAuditWithRustWorker(
          {
            mode: 'REF_RETURN',
            ruleId: 'R7_HS_REF_RETURN',
            minVoidClearanceMm: 0.25,
            minPlaneEdgeMm: 0.4,
            maxReturnViaDistMm: 3.0,
            maxViaStubMm: null,
            refPlaneBounds: scene.board,
            refPlaneVoids: voids,
            signalTraces: hsTraces.slice(0, 60).map((t) => ({
              id: t.id,
              layer: t.layer,
              a: t.a,
              b: t.b,
              widthNm: t.widthNm,
            })),
            transitions: hsTransitions,
            gndReturnVias: gndVias.map((g) => ({ xNm: g.xNm, yNm: g.yNm })),
          },
          { binPath: opts.binPath },
        );
        if (r7Res.ok && r7Res.status === 'Fail') {
          addFinding({
            suite: 'si_pi_geometry',
            rule_id: r7Res.ruleId,
            status: 'Fail',
            severity: 'warn',
            title: '高速信号跨挖槽/板边或换层缺少就近回流地过孔',
            detail: r7Res.witness,
            nets: [...new Set(hsTraces.map((t) => t.net))].slice(0, 6),
            refs: [],
            repair_hint: 'live_micro',
          });
        }
      }
    }

    // R8: Exposed thermal pad (EPAD) via density check
    for (const part of scene.parts) {
      if (part.addIntoBom === false || part.pins.length < 8) continue;
      const epad = part.pins.find((p) => {
        const w = nmToMm(p.bounds.maxXNm - p.bounds.minXNm);
        const h = nmToMm(p.bounds.maxYNm - p.bounds.minYNm);
        return w >= 1.8 && h >= 1.8 && (isGndNet(p.net) || /EP|PAD|THERM/i.test(p.number));
      });
      if (!epad) continue;
      const fpThermalVias = (part.holes ?? [])
        .filter((h) => h.kind === 'via')
        .map((h) => ({
          id: h.id,
          center: { xNm: Math.round((h.bounds.minXNm + h.bounds.maxXNm) / 2), yNm: Math.round((h.bounds.minYNm + h.bounds.maxYNm) / 2) },
          drillNm: Math.max(200_000, Math.round((h.bounds.maxXNm - h.bounds.minXNm) * 0.55)),
          solidConnected: true,
        }));
      const freeInEpad = vias
        .filter(
          (v) =>
            v.xNm >= epad.bounds.minXNm &&
            v.xNm <= epad.bounds.maxXNm &&
            v.yNm >= epad.bounds.minYNm &&
            v.yNm <= epad.bounds.maxYNm,
        )
        .map((v) => ({
          id: v.id,
          center: { xNm: v.xNm, yNm: v.yNm },
          drillNm: v.holeNm,
          solidConnected: true,
        }));
      const r8Res = await runSiPiAuditWithRustWorker(
        {
          mode: 'THERMAL_PAD',
          ruleId: `R8_EPAD_${part.ref}`,
          epadBounds: epad.bounds,
          minInPadVias: 2,
          minDensityPerMm2: 0.15,
          maxCoverageRadiusMm: 2.0,
          requireSolidConnection: false,
          vias: [...fpThermalVias, ...freeInEpad],
        },
        { binPath: opts.binPath },
      );
      if (r8Res.ok && r8Res.status === 'Fail') {
        addFinding({
          suite: 'si_pi_geometry',
          rule_id: r8Res.ruleId,
          status: 'Fail',
          severity: 'warn',
          title: `器件 ${part.ref} 裸露散热焊盘 (EPAD) 散热过孔不足`,
          detail: `${r8Res.witness}（当前有效过孔 ${r8Res.metrics.in_pad_valid_count ?? '0'} 颗）`,
          nets: epad.net ? [epad.net] : [],
          refs: [part.ref],
          location_mm: { x: r3(nmToMm(epad.xNm)), y: r3(nmToMm(epad.yNm)) },
          repair_hint: 'live_micro',
        });
      }
    }
  }

  // =========================================================================
  // Suite 4A: Post-Layout Parasitic PDN Impedance Sweep (`MNA_SIM PDN_Z11`)
  // =========================================================================
  if (requestedSuites.includes('pdn_ac')) {
    const pdnRows: NonNullable<PcbSimReport['summary_metrics']['pdn_ac']> = [];
    for (const net of [...powerNets].slice(0, 6)) {
      const railCaps = scene.parts
        .filter(
          (p) =>
            p.addIntoBom !== false &&
            /^C\d/i.test(p.ref) &&
            p.pins.some((pin) => pin.net === net) &&
            p.pins.some((pin) => isGndNet(pin.net)),
        )
        .slice(0, 12);
      if (railCaps.length === 0) continue;

      const userLoad = powerLoadMap.get(net.toUpperCase());
      const targetZ = userLoad?.target_impedance_ohm ?? 1.0;
      const netTracks = tracksByNet.get(net) ?? [];
      const totalLenMm = Math.max(2, netTracks.reduce((acc, t) => acc + trackLengthMm(t), 0));
      const trunkL = Math.max(1e-9, Math.min(60e-9, (totalLenMm / Math.max(1, railCaps.length)) * stackup.inductanceNhPerMm * 1e-9));
      const trunkR = Math.max(0.01, totalLenMm * 0.002);

      const elements: MnaElementInput[] = [
        // Upstream VRM source model connected to `vrm` -> `rail`
        { kind: 'R', id: 'Rvrm', n1: 'vrm', n2: '0', ohm: 0.08 },
        { kind: 'L', id: 'Lvrm', n1: 'vrm', n2: 'rail', henry: 15e-9 + trunkL * 0.5 },
        { kind: 'R', id: 'Rtrunk', n1: 'rail', n2: 'ic_pwr', ohm: trunkR },
        { kind: 'L', id: 'Ltrunk', n1: 'rail', n2: 'ic_pwr', henry: trunkL },
      ];
      railCaps.forEach((cap, idx) => {
        const capF = parseCapacitanceFarads(cap.name) ?? 100e-9;
        const { esrOhm, eslH } = estimateMlccParasitics(cap, capF);
        const hostNode = idx % 2 === 0 ? 'ic_pwr' : 'rail';
        elements.push({
          kind: 'C',
          id: `C_${idx}`,
          n1: hostNode,
          n2: '0',
          farad: capF,
          esrOhm,
          eslH: eslH + 0.5e-9,
        });
      });
      missingEvidence.add(`capacitorEsrEsl:${net}`);

      const mna = await runMnaSimRust(
        {
          mode: 'PDN_Z11',
          p1: 10e3,
          p2: 200e6,
          p3: 91,
          elements,
          ports: [{ idx: 1, nPos: 'ic_pwr', nNeg: '0', z0Ohm: 50 }],
          missingEvidence: ['capacitorEsrEsl'],
        },
        { binPath: opts.binPath },
      );

      if (mna.ok && mna.pdnZ11) {
        const peakZ = r3(mna.pdnZ11.zMaxOhm);
        const peakF = r2(mna.pdnZ11.fZmaxHz / 1e6);
        const isWarn = peakZ > targetZ;
        const isBlocker = peakZ > targetZ * 5.0;
        pdnRows.push({
          net,
          cap_count: railCaps.length,
          peak_z_ohm: peakZ,
          peak_freq_mhz: peakF,
          target_z_ohm: targetZ,
          status: isBlocker ? 'Fail' : 'Pass',
        });
        if (isBlocker || isWarn) {
          addFinding({
            suite: 'pdn_ac',
            rule_id: 'SIM_PDN_Z11_PEAK',
            status: isBlocker ? 'Fail' : 'Pass',
            severity: isBlocker ? 'blocker' : 'warn',
            title: `电源轨 ${net} PDN 交流反谐振阻抗峰偏高`,
            detail: `基于实板走线寄生电感 + ${railCaps.length} 颗实装去耦电容（Rust MNA 10kHz–200MHz 扫频），峰值 |Z11|=${peakZ}Ω @ ${peakF}MHz（目标 ≤${targetZ}Ω）`,
            observed: `${peakZ}Ω @ ${peakF}MHz`,
            limit: `≤ ${targetZ}Ω`,
            nets: [net],
            refs: railCaps.map((c) => c.ref).slice(0, 6),
            repair_hint: 'sandbox_repack',
          });
        }
      }
    }
    if (pdnRows.length > 0) {
      assumptions.push('PDN AC 仿真采用按封装尺寸推算的 MLCC 典型 ESR/ESL 与默认 VRM 等效内阻（80mΩ / 15nH）');
      summaryMetrics.pdn_ac = pdnRows;
    }
  }

  // =========================================================================
  // Suite 4B: Post-Layout Signal Channel S21 & Transient Step (`MNA_SIM`)
  // =========================================================================
  if (requestedSuites.includes('signal_channel')) {
    const chRows: NonNullable<PcbSimReport['summary_metrics']['signal_channel']> = [];
    const candNets = [
      ...(opts.critical_nets ?? []),
      ...[...tracksByNet.entries()]
        .filter(([n]) => !isGndNet(n) && !isPowerNet(n) && HS_AGGRESSOR_RE.test(n))
        .sort((a, b) => b[1].reduce((s, t) => s + trackLengthMm(t), 0) - a[1].reduce((s, t) => s + trackLengthMm(t), 0))
        .map(([n]) => n),
    ];
    const uniqueCrit = [...new Set(candNets)].filter((n) => (tracksByNet.get(n)?.length ?? 0) > 0).slice(0, 4);

    for (const net of uniqueCrit) {
      const netTracks = tracksByNet.get(net) ?? [];
      const lenMm = netTracks.reduce((acc, t) => acc + trackLengthMm(t), 0);
      if (lenMm < 5) continue;
      const viaCount = (viasByNet.get(net) ?? []).length;
      const wAvg = netTracks.reduce((acc, t) => acc + nmToMm(t.widthNm), 0) / netTracks.length;
      const z0 = computeMicrostripZ0(wAvg, stackup.dielectricHMm, stackup.er, outerOz * 0.035);
      // Propagation speed v ≈ c / sqrt(er_eff) ~ 155 mm/ns => Td = lenMm / 155 ns
      const tdS = (lenMm / 155) * 1e-9;
      const lTotal = Math.max(0.5e-9, tdS * z0 + viaCount * 0.6e-9);
      const cTotal = Math.max(0.5e-12, tdS / z0 + viaCount * 0.35e-12);
      const rTotal = Math.max(0.05, lenMm * 0.004);
      const sections = 4;
      const elementsS: MnaElementInput[] = [];
      let prev = 'in';
      for (let k = 0; k < sections; k++) {
        const mid = `m${k}`;
        const next = k === sections - 1 ? 'out' : `n${k}`;
        elementsS.push(
          { kind: 'C', id: `Ca_${k}`, n1: prev, n2: '0', farad: cTotal / (2 * sections) },
          { kind: 'R', id: `R_${k}`, n1: prev, n2: mid, ohm: rTotal / sections },
          { kind: 'L', id: `L_${k}`, n1: mid, n2: next, henry: lTotal / sections },
          { kind: 'C', id: `Cb_${k}`, n1: next, n2: '0', farad: cTotal / (2 * sections) },
        );
        prev = next;
      }

      const sp = await runMnaSimRust(
        {
          mode: 'SPARAM2',
          p1: 1e6,
          p2: 1e9,
          p3: 61,
          elements: elementsS,
          ports: [
            { idx: 1, nPos: 'in', nNeg: '0', z0Ohm: 50 },
            { idx: 2, nPos: 'out', nNeg: '0', z0Ohm: 50 },
          ],
        },
        { binPath: opts.binPath },
      );

      // Step transient overshoot with 33 Ohm CMOS driver & 10 pF receiver input C (starts at vInit=0 -> step to 3.3V)
      const elementsT: MnaElementInput[] = [
        { kind: 'V', id: 'Vdrv', nPos: 'drv', nNeg: '0', dcV: 3.3 },
        { kind: 'R', id: 'Rdrv', n1: 'drv', n2: 'in', ohm: 33 },
        ...elementsS.map((el) => (el.kind === 'C' ? { ...el, vInit: 0 } : el)),
        { kind: 'C', id: 'Cload', n1: 'out', n2: '0', farad: 10e-12, vInit: 0 },
      ];
      const tran = await runMnaSimRust(
        {
          mode: 'TRAN',
          p1: 0.25e-9,
          p2: 25e-9,
          p3: 2,
          elements: elementsT,
          probeNodes: [{ label: 'Vout', nodeName: 'out' }],
        },
        { binPath: opts.binPath },
      );

      const bwMhz =
        sp.ok && sp.sparam2 && Number.isFinite(sp.sparam2.fHiHz) && sp.sparam2.fHiHz > 0
          ? r2(sp.sparam2.fHiHz / 1e6)
          : undefined;
      const stat = tran.ok ? tran.tran?.stats?.[0] : undefined;
      const overshootPct = stat && Number.isFinite(stat.overshootPct) ? r2(stat.overshootPct) : undefined;
      const isWarn = overshootPct !== undefined && overshootPct > 20;
      const isBlocker = overshootPct !== undefined && overshootPct > 35;

      chRows.push({
        net,
        length_mm: r2(lenMm),
        via_count: viaCount,
        ...(bwMhz !== undefined ? { bw_3db_mhz: bwMhz } : {}),
        ...(overshootPct !== undefined ? { overshoot_pct: overshootPct } : {}),
        status: isBlocker ? 'Fail' : 'Pass',
      });

      if (isBlocker || isWarn) {
        addFinding({
          suite: 'signal_channel',
          rule_id: 'SIM_CHANNEL_OVERSHOOT',
          status: isBlocker ? 'Fail' : 'Pass',
          severity: isBlocker ? 'blocker' : 'warn',
          title: `关键信号通道 ${net} 阶跃过冲偏大`,
          detail: `走线长 ${r2(lenMm)}mm（${viaCount} 颗过孔，估算 Z0=${r2(z0)}Ω），33Ω 驱动/10pF 负载阶跃仿真过冲 ${overshootPct}%${bwMhz ? `，3dB 带宽 ${bwMhz}MHz` : ''}（建议缩短路径、减少换层或核查源端串阻）`,
          observed: `过冲 ${overshootPct}%`,
          limit: '过冲 ≤ 20% (阻断 >35%)',
          nets: [net],
          refs: [],
          repair_hint: 'live_micro',
        });
      }
    }
    if (chRows.length > 0) {
      assumptions.push('信号通道瞬态仿真默认采用 33Ω CMOS 输出驱动与 10pF 负载电容');
      summaryMetrics.signal_channel = chRows;
    }
  }

  // =========================================================================
  // Suite 5: Steady-State Thermal Hotspot & Heat-Sensitive Neighbor Screener
  // =========================================================================
  if (requestedSuites.includes('thermal')) {
    const thRows: NonNullable<PcbSimReport['summary_metrics']['thermal']> = [];
    const hintMap = new Map<string, ThermalPowerHint>();
    for (const h of opts.power_dissipation ?? []) {
      if (h.ref?.trim()) hintMap.set(h.ref.trim().toUpperCase(), h);
    }
    const hotParts = scene.parts.filter(
      (p) =>
        p.addIntoBom !== false &&
        (hintMap.has(p.ref.toUpperCase()) || (POWER_IC_NAME_RE.test(p.name ?? '') && /^(?:U|Q)\d/i.test(p.ref))),
    );
    const crystals = scene.parts.filter((p) => p.addIntoBom !== false && CRYSTAL_REF_RE.test(p.ref));

    for (const hp of hotParts.slice(0, 8)) {
      const hint = hintMap.get(hp.ref.toUpperCase());
      const powerW = hint?.power_w ?? 0.35;
      if (!hint) missingEvidence.add(`power_dissipation_w:${hp.ref}`);
      const thermalViaCount =
        (hp.holes ?? []).filter((h) => h.kind === 'via').length +
        vias.filter(
          (v) =>
            v.xNm >= hp.bounds.minXNm - 500_000 &&
            v.xNm <= hp.bounds.maxXNm + 500_000 &&
            v.yNm >= hp.bounds.minYNm - 500_000 &&
            v.yNm <= hp.bounds.maxYNm + 500_000 &&
            (isGndNet(v.net) || isPowerNet(v.net)),
        ).length;
      const bodyAreaMm2 = Math.max(
        2,
        nmToMm(hp.frame.maxXNm - hp.frame.minXNm) * nmToMm(hp.frame.maxYNm - hp.frame.minYNm),
      );
      // Package-area + thermal-via RthetaJA approximation (°C/W)
      const baseRja = Math.max(35, Math.min(220, 190 / Math.sqrt(bodyAreaMm2 / 4)));
      const viaFactor = 1 / (1 + Math.min(12, thermalViaCount) * 0.07);
      const planeFactor = hasDedicatedGndPlane ? 0.78 : 1.0;
      const rja = baseRja * viaFactor * planeFactor;
      const estTj = r2(ambientC + powerW * rja);
      const maxTj = hint?.max_tj_c ?? 110;
      const isBlocker = estTj > maxTj;
      const isWarn = !isBlocker && estTj > maxTj - 20;

      thRows.push({
        ref: hp.ref,
        power_w: powerW,
        thermal_vias: thermalViaCount,
        est_tj_c: estTj,
        status: isBlocker ? 'Fail' : 'Pass',
      });
      if (isBlocker || isWarn) {
        addFinding({
          suite: 'thermal',
          rule_id: 'SIM_THERMAL_JUNCTION',
          status: isBlocker ? 'Fail' : 'Pass',
          severity: isBlocker ? 'blocker' : 'warn',
          title: `功率器件 ${hp.ref} 稳态结温估算偏高`,
          detail: `按功耗 ${powerW}W、周边散热过孔 ${thermalViaCount} 颗、RθJA≈${r2(rja)}°C/W 估算 Tj≈${estTj}°C（环境 ${ambientC}°C，上限 ${maxTj}°C）`,
          observed: `Tj≈${estTj}°C`,
          limit: `≤ ${maxTj}°C`,
          nets: [],
          refs: [hp.ref],
          location_mm: { x: r3(nmToMm(hp.xNm)), y: r3(nmToMm(hp.yNm)) },
          repair_hint: thermalViaCount < 4 ? 'live_micro' : 'sandbox_repack',
        });
      }

      // Check proximity to crystals (< 4 mm from hot power device)
      for (const xt of crystals) {
        const dMm = ptDistMm({ xNm: hp.xNm, yNm: hp.yNm }, { xNm: xt.xNm, yNm: xt.yNm });
        if (dMm < 4.0 && powerW >= 0.3) {
          addFinding({
            suite: 'thermal',
            rule_id: 'SIM_THERMAL_CRYSTAL_PROXIMITY',
            status: 'Pass',
            severity: 'warn',
            title: `发热器件 ${hp.ref} 距晶振 ${xt.ref} 过近`,
            detail: `中心距仅 ${r2(dMm)}mm（建议 ≥4mm 避免热漂移影响时钟精度）`,
            observed: `${r2(dMm)} mm`,
            limit: '≥ 4.0 mm',
            nets: [],
            refs: [hp.ref, xt.ref],
            location_mm: { x: r3(nmToMm(xt.xNm)), y: r3(nmToMm(xt.yNm)) },
            repair_hint: 'sandbox_repack',
          });
        }
      }
    }
    summaryMetrics.thermal = thRows;
  }

  // Reference constraints info if present
  if (constraints?.net_rules?.length) {
    assumptions.push(`已载入 pcb-constraints.yaml 中 ${constraints.net_rules.length} 条网络规则参考`);
  }

  const blockerCount = findings.filter((f) => f.severity === 'blocker').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  const infoCount = findings.filter((f) => f.severity === 'info').length;
  const failCount = findings.filter((f) => f.status === 'Fail').length;
  const unknownCount = findings.filter((f) => f.status === 'Unknown').length;
  const naCount = findings.filter((f) => f.status === 'Na').length;
  const passCount = findings.filter((f) => f.status === 'Pass').length;

  // Group repair tickets for bounce-back to pcb_floorplan
  const ticketMap = new Map<
    string,
    { repair_hint: 'live_micro' | 'sandbox_repack'; suite: PcbSimSuiteName; blocker_count: number; warn_count: number; nets: Set<string>; refs: Set<string>; titles: string[] }
  >();
  for (const f of findings) {
    if (f.severity === 'info' || f.repair_hint === 'none') continue;
    const key = `${f.repair_hint}:${f.suite}`;
    let t = ticketMap.get(key);
    if (!t) {
      t = {
        repair_hint: f.repair_hint,
        suite: f.suite,
        blocker_count: 0,
        warn_count: 0,
        nets: new Set(),
        refs: new Set(),
        titles: [],
      };
      ticketMap.set(key, t);
    }
    if (f.severity === 'blocker') t.blocker_count++;
    else t.warn_count++;
    for (const n of f.nets) t.nets.add(n);
    for (const r of f.refs) t.refs.add(r);
    if (t.titles.length < 3) t.titles.push(f.title);
  }
  const repairTickets = [...ticketMap.values()].map((t) => ({
    repair_hint: t.repair_hint,
    suite: t.suite,
    blocker_count: t.blocker_count,
    warn_count: t.warn_count,
    nets: [...t.nets].slice(0, 10),
    refs: [...t.refs].slice(0, 10),
    action_summary: t.titles.join('；'),
  }));

  const hasMicro = repairTickets.some((t) => t.repair_hint === 'live_micro' && t.blocker_count > 0);
  const hasSandbox = repairTickets.some((t) => t.repair_hint === 'sandbox_repack' && t.blocker_count > 0);
  const recommendedScope: PcbSimReport['recommended_repair_scope'] =
    blockerCount === 0 ? 'none' : hasMicro && hasSandbox ? 'mixed' : hasSandbox ? 'sandbox_repack' : 'live_micro';

  return {
    ok: true,
    verdict: blockerCount === 0 ? 'pass' : 'fail',
    generated_at: new Date().toISOString(),
    stackup: {
      preset: stackup.preset,
      layer_count: copperLayerCount,
      outer_copper_oz: outerOz,
      inner_copper_oz: innerOz,
      dielectric_h_mm: stackup.dielectricHMm,
      er: stackup.er,
      board_thickness_mm: stackup.boardThicknessMm,
      has_dedicated_gnd_plane: hasDedicatedGndPlane,
    },
    suites_executed: requestedSuites,
    counts: {
      blocker: blockerCount,
      warn: warnCount,
      info: infoCount,
      pass: passCount,
      fail: failCount,
      unknown: unknownCount,
      na: naCount,
    },
    recommended_repair_scope: recommendedScope,
    summary_metrics: summaryMetrics,
    findings,
    repair_tickets: repairTickets,
    assumptions: [...new Set(assumptions)],
    missing_evidence: [...missingEvidence],
    scope_limitations: scopeLimitations,
    duration_ms: Date.now() - started,
  };
}

export function createPcbSimulateService(deps: {
  patchService: ReturnType<typeof createPcbPatchService>;
}) {
  return {
    async runSimulation(opts: PcbSimulateOptions = {}): Promise<PcbSimReport> {
      const scene = opts.sceneOverride ?? (await deps.patchService.captureLiveScene(opts.session)).scene;
      return runPcbSimulationOnScene(scene, opts);
    },
  };
}
