// Extracted from jlcOrderDfmCore.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIL_TO_MM, round3 } from './geometry.js';

// 3. Local JLC-DFM Rule Calibration Loader (3-band danger / warn / ok)
// ============================================================================

export interface JlcDfmRuleBandMm {
  dangerMm: number;
  warnMm: number;
  okMm: number;
}

export interface JlcDfmRuleCalibration {
  source: 'installed_jlc_dfm' | 'embedded_snapshot';
  configPath?: string;
  line2edge: JlcDfmRuleBandMm;
  pad2edge: JlcDfmRuleBandMm;
  via2pad: JlcDfmRuleBandMm;
  line2line: JlcDfmRuleBandMm;
  lines: JlcDfmRuleBandMm;
  pth_ar: JlcDfmRuleBandMm;
  pth_2_pth: JlcDfmRuleBandMm;
  slot_width: JlcDfmRuleBandMm;
  comp2comp: JlcDfmRuleBandMm;
  comp2edge: JlcDfmRuleBandMm;
  comp2hole: JlcDfmRuleBandMm;
  ss2pad: JlcDfmRuleBandMm;
  ss2pth: JlcDfmRuleBandMm;
  ssl_w: JlcDfmRuleBandMm;
  c2c_size_ratio: { danger: number; warn: number; ok: number };
}

/**
 * Snapshot calibrated from SZJLC `jlc-dfm/rule/dfm_rule_config.json` (mil -> mm, 1 mil = 0.0254 mm).
 */
export const EMBEDDED_JLC_DFM_RULE_CALIBRATION: JlcDfmRuleCalibration = {
  source: 'embedded_snapshot',
  line2edge: { dangerMm: 6 * MIL_TO_MM, warnMm: 8 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  pad2edge: { dangerMm: 5 * MIL_TO_MM, warnMm: 8 * MIL_TO_MM, okMm: 16 * MIL_TO_MM },
  via2pad: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  line2line: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  lines: { dangerMm: 4 * MIL_TO_MM, warnMm: 5 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  pth_ar: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  pth_2_pth: { dangerMm: 7 * MIL_TO_MM, warnMm: 8 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  slot_width: { dangerMm: 24 * MIL_TO_MM, warnMm: 32 * MIL_TO_MM, okMm: 40 * MIL_TO_MM },
  comp2comp: { dangerMm: 8 * MIL_TO_MM, warnMm: 12 * MIL_TO_MM, okMm: 16 * MIL_TO_MM },
  comp2edge: { dangerMm: 20 * MIL_TO_MM, warnMm: 32 * MIL_TO_MM, okMm: 40 * MIL_TO_MM },
  comp2hole: { dangerMm: 8 * MIL_TO_MM, warnMm: 10 * MIL_TO_MM, okMm: 12 * MIL_TO_MM },
  ss2pad: { dangerMm: 5 * MIL_TO_MM, warnMm: 7 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  ss2pth: { dangerMm: 5 * MIL_TO_MM, warnMm: 7 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  ssl_w: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  c2c_size_ratio: { danger: 0.06, warn: 0.1, ok: 0.15 },
};

function parseRuleBandMilToMm(raw: unknown, fallback: JlcDfmRuleBandMm): JlcDfmRuleBandMm {
  if (!Array.isArray(raw) || raw.length < 3) return fallback;
  const [a, b, c] = raw.map(Number);
  if (![a, b, c].every((v) => Number.isFinite(v) && v >= 0)) return fallback;
  return { dangerMm: a * MIL_TO_MM, warnMm: b * MIL_TO_MM, okMm: c * MIL_TO_MM };
}

function parseRuleBandRatio(
  raw: unknown,
  fallback: { danger: number; warn: number; ok: number },
): { danger: number; warn: number; ok: number } {
  if (!Array.isArray(raw) || raw.length < 3) return fallback;
  const [a, b, c] = raw.map(Number);
  if (![a, b, c].every((v) => Number.isFinite(v) && v >= 0)) return fallback;
  return { danger: a, warn: b, ok: c };
}

function candidateJlcDfmRulePaths(opts?: {
  jlcDfmRulePath?: string;
  jlcDfmDir?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const customEnvProvided = opts?.env !== undefined;
  const env = opts?.env ?? process.env;
  const out: string[] = [];
  if (opts?.jlcDfmRulePath?.trim()) {
    out.push(opts.jlcDfmRulePath.trim());
    // When caller explicitly pins a specific rule path alongside an isolated env, do not silently fall through to host defaults
    if (customEnvProvided) return out;
  }
  if (opts?.jlcDfmDir?.trim()) {
    out.push(path.join(opts.jlcDfmDir.trim(), 'rule', 'dfm_rule_config.json'));
  }
  const envPath = env.JLC_DFM_PATH?.trim();
  if (envPath) {
    if (envPath.toLowerCase().endsWith('.json')) {
      out.push(envPath);
    } else if (envPath.toLowerCase().endsWith('.exe')) {
      out.push(path.join(path.dirname(envPath), 'rule', 'dfm_rule_config.json'));
    } else {
      out.push(path.join(envPath, 'rule', 'dfm_rule_config.json'));
    }
  }
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    out.push(path.join(localAppData, 'Programs', 'SZJLC', 'jlc-dfm', 'rule', 'dfm_rule_config.json'));
  }
  if (!customEnvProvided) {
    const home = os.homedir();
    if (home) {
      out.push(path.join(home, 'AppData', 'Local', 'Programs', 'SZJLC', 'jlc-dfm', 'rule', 'dfm_rule_config.json'));
    }
    out.push(
      'C:\\Program Files\\SZJLC\\jlc-dfm\\rule\\dfm_rule_config.json',
      'C:\\Program Files (x86)\\SZJLC\\jlc-dfm\\rule\\dfm_rule_config.json',
    );
  }
  return [...new Set(out)];
}

export function loadJlcDfmRuleCalibration(opts?: {
  jlcDfmRulePath?: string;
  jlcDfmDir?: string;
  env?: NodeJS.ProcessEnv;
}): JlcDfmRuleCalibration {
  for (const p of candidateJlcDfmRulePaths(opts)) {
    try {
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<
        string,
        { ranges?: Record<string, { range?: unknown }> }
      >;
      const sig = parsed.jlc_analysis_signal_outer?.ranges ?? {};
      const drill = parsed.jlc_analysis_drill?.ranges ?? {};
      const smt = parsed.jlc_analysis_smt?.ranges ?? {};
      const ss = parsed.jlc_analysis_ss?.ranges ?? {};
      const base = EMBEDDED_JLC_DFM_RULE_CALIBRATION;
      return {
        source: 'installed_jlc_dfm',
        configPath: p,
        line2edge: parseRuleBandMilToMm(sig.line2edge?.range, base.line2edge),
        pad2edge: parseRuleBandMilToMm(sig.pad2edge?.range, base.pad2edge),
        via2pad: parseRuleBandMilToMm(sig.via2pad?.range, base.via2pad),
        line2line: parseRuleBandMilToMm(sig.line2line?.range, base.line2line),
        lines: parseRuleBandMilToMm(sig.lines?.range, base.lines),
        pth_ar: parseRuleBandMilToMm(sig.pth_ar?.range, base.pth_ar),
        pth_2_pth: parseRuleBandMilToMm(drill.pth_2_pth?.range, base.pth_2_pth),
        slot_width: parseRuleBandMilToMm(drill.slot_width?.range, base.slot_width),
        comp2comp: parseRuleBandMilToMm(smt.comp2comp?.range, base.comp2comp),
        comp2edge: parseRuleBandMilToMm(smt.comp2edge?.range, base.comp2edge),
        comp2hole: parseRuleBandMilToMm(smt.comp2hole?.range, base.comp2hole),
        ss2pad: parseRuleBandMilToMm(ss.ss2pad?.range, base.ss2pad),
        ss2pth: parseRuleBandMilToMm(ss.ss2pth?.range, base.ss2pth),
        ssl_w: parseRuleBandMilToMm(ss.ssl_w?.range, base.ssl_w),
        c2c_size_ratio: parseRuleBandRatio(smt.c2c_size?.range, base.c2c_size_ratio),
      };
    } catch {
      /* try next candidate */
    }
  }
  return { ...EMBEDDED_JLC_DFM_RULE_CALIBRATION };
}

// ============================================================================
// 4. IPC-2152 Conservative Current-Carrying Trace Width Helper
// ============================================================================

/**
 * Compute conservative IPC-2152 / IPC-2221 trace width (mm) for a given DC current (mA),
 * copper weight (oz), internal/external layer, and allowable temperature rise (°C).
 *
 * Uses the standard power-law cross-section fit `A_mil2 = (I / (k * dT^0.44))^(1/0.725)`
 * with conservative air-cooled coefficients (`k_ext = 0.048`, `k_int = 0.024`) and copper
 * thickness `1.378 mil/oz`.
 */
export function ipc2152MinTraceWidthMm(
  currentMa: number,
  copperOz = 1,
  isInternal = false,
  tempRiseC = 10,
): number {
  if (!Number.isFinite(currentMa) || currentMa <= 0) return 0;
  const amps = currentMa / 1000;
  const dT = Math.max(1, Number.isFinite(tempRiseC) ? tempRiseC : 10);
  const oz = Math.max(0.5, Number.isFinite(copperOz) ? copperOz : 1);
  const k = isInternal ? 0.024 : 0.048;
  const areaMil2 = Math.pow(amps / (k * Math.pow(dT, 0.44)), 1 / 0.725);
  const thicknessMil = oz * 1.378;
  const widthMil = areaMil2 / thicknessMil;
  return round3(widthMil * MIL_TO_MM);
}

// ============================================================================
