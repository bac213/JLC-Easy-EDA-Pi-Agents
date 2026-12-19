//! Pure safe-Rust (`#![forbid(unsafe_code)]`, 0 external crates) board-level MNA linear AC,
//! S-parameter, Tian bidirectional loop-gain, PDN impedance, and TR-BDF2 transient kernel.
//!
//! Strict honesty boundary:
//! - Linear small-signal / linear transient MNA only (no large-signal slew-rate clipping,
//!   core saturation, diode clamp conduction, or nonlinear switch THD).
//! - Missing datasheet parasitics (inductor Q/DCR, MLCC DC-bias C_eff/ESR/ESL, switch Ron/Coff)
//!   are explicitly surfaced via `missing_evidence` and `scope_limitations`.

use std::error::Error;
use std::fmt;

pub mod rf_analog;
pub mod solver;
pub mod topology;
pub mod transient;

#[cfg(test)]
mod tests;

pub use rf_analog::{
    compute_tian_from_abcd, compute_tian_from_abcd_checked, compute_transient_probe_stats,
    compute_transient_probe_stats_checked, solve_pdn_z11, solve_sparam2, solve_tian_ac,
    PdnZ11Point, PdnZ11Result, PortSpec, SParam2Point, SParam2Result, TargetSource, TianAcPoint,
    TianAcResult, TransientProbeStat,
};
pub use solver::{
    pow2_f64, CscMatrix, DenseMatrix, LinearFactor, MnaScalar, RuizScales, SolveDiagnostics,
    SolverBackend, MAX_DENSE_MATRIX_BYTES, SPARSE_THRESHOLD,
};
pub use topology::{
    check_topology, expand_elements, ExpandedCircuit, PrecheckReport, TopologyCheckMode,
};
pub use transient::{
    compile_circuit, compile_circuit_with_mode, solve_ac_sweep, solve_dc, solve_transient,
    trbdf2_trial, AcPoint, AcSweepResult, CompiledMna, DcSolution, LinDaeSystem, TransientResult,
    TransientSample, DEFAULT_MAX_TRANSIENT_MEMORY_BYTES,
};

/// Default mandatory linear MNA scope limitation notices.
pub const LINEAR_MNA_SCOPE_LIMITATIONS: [&str; 2] = [
    "Linear MNA small-signal/transient kernel only: does NOT verify large-signal op-amp slew-rate limiting, rail clipping, ESD/input-clamp diode conduction, inductor core saturation, MOSFET thermal runaway, or nonlinear ADC switch THD.",
    "Passive component values must incorporate MLCC DC-bias derating (C_eff), inductor finite-Q/DCR, and PCB pad/via ESL externally before invocation; nominal-only inputs cannot sign off worst-case production corners.",
];

/// Compact node index (`NodeId(0)` is always reference ground `GND`, v_0 == 0).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct NodeId(pub usize);

impl NodeId {
    pub const GND: Self = Self(0);
}

/// Compact MNA extra-branch current index (for V, L, E, H, IdealWire elements).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct BranchId(pub usize);

/// Pure safe-Rust IEEE-754 complex number with Smith robust division.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Complex64 {
    pub re: f64,
    pub im: f64,
}

/// Exact unbiased base-2 exponent of a positive finite `f64` (handles subnormals without `log2`).
#[inline]
pub fn unbiased_exp_pos(v: f64) -> i32 {
    if !(v > 0.0 && v.is_finite()) {
        return 0;
    }
    let bits = v.to_bits();
    let biased = ((bits >> 52) & 0x7ff) as i32;
    if biased == 0 {
        let scaled = v * pow2_f64(54);
        let sb = ((scaled.to_bits() >> 52) & 0x7ff) as i32;
        sb - 1023 - 54
    } else {
        biased - 1023
    }
}

/// Exact IEEE-754 power-of-2 scaling `v * 2^exp` in staged normal factors (zero mantissa rounding).
#[inline]
pub fn ldexp_pow2(mut v: f64, exp: i32) -> f64 {
    if v == 0.0 || !v.is_finite() || exp == 0 {
        return v;
    }
    let mut rem = exp.clamp(-2200, 2200);
    while rem > 1023 {
        v *= pow2_f64(1023);
        rem -= 1023;
    }
    while rem < -1022 {
        v *= pow2_f64(-1022);
        rem += 1022;
    }
    v * pow2_f64(rem)
}

impl Complex64 {
    pub const ZERO: Self = Self { re: 0.0, im: 0.0 };
    pub const ONE: Self = Self { re: 1.0, im: 0.0 };
    pub const I: Self = Self { re: 0.0, im: 1.0 };

    #[inline]
    pub const fn new(re: f64, im: f64) -> Self {
        Self { re, im }
    }

    #[inline]
    pub const fn from_real(re: f64) -> Self {
        Self { re, im: 0.0 }
    }

    #[inline]
    pub fn is_finite(self) -> bool {
        self.re.is_finite() && self.im.is_finite()
    }

    #[inline]
    pub fn abs(self) -> f64 {
        self.re.hypot(self.im)
    }

    #[inline]
    pub fn abs_inf(self) -> f64 {
        self.re.abs().max(self.im.abs())
    }

    #[inline]
    pub fn norm_sqr(self) -> f64 {
        self.re * self.re + self.im * self.im
    }

    #[inline]
    pub fn conj(self) -> Self {
        Self {
            re: self.re,
            im: -self.im,
        }
    }

    #[inline]
    pub fn arg_rad(self) -> f64 {
        self.im.atan2(self.re)
    }

    #[inline]
    pub fn arg_deg(self) -> f64 {
        self.arg_rad().to_degrees()
    }

    #[inline]
    pub fn db20(self) -> f64 {
        let m = self.abs();
        if !m.is_finite() {
            f64::NAN
        } else if m <= 1e-300 {
            -6000.0
        } else {
            20.0 * m.log10()
        }
    }

    #[inline]
    pub fn scale(self, s: f64) -> Self {
        Self {
            re: self.re * s,
            im: self.im * s,
        }
    }

    #[inline]
    pub fn scale_pow2(self, exp: i32) -> Self {
        Self {
            re: ldexp_pow2(self.re, exp),
            im: ldexp_pow2(self.im, exp),
        }
    }

    /// Exponent-normalized Smith complex division (overflow/underflow-safe across full IEEE-754 range).
    #[inline]
    pub fn div_smith(self, rhs: Self) -> Self {
        if !self.is_finite() || !rhs.is_finite() {
            return Self::new(f64::NAN, f64::NAN);
        }
        let den_inf = rhs.abs_inf();
        if den_inf == 0.0 {
            return Self::new(f64::NAN, f64::NAN);
        }
        let num_inf = self.abs_inf();
        if num_inf == 0.0 {
            return Self::ZERO;
        }
        let e_num = unbiased_exp_pos(num_inf);
        let e_den = unbiased_exp_pos(den_inf);
        let a = self.scale_pow2(-e_num);
        let b = rhs.scale_pow2(-e_den);
        let q = if b.re.abs() >= b.im.abs() {
            let r = b.im / b.re;
            let den = b.re + b.im * r;
            Self {
                re: (a.re + a.im * r) / den,
                im: (a.im - a.re * r) / den,
            }
        } else {
            let r = b.re / b.im;
            let den = b.im + b.re * r;
            Self {
                re: (a.re * r + a.im) / den,
                im: (a.im * r - a.re) / den,
            }
        };
        q.scale_pow2(e_num - e_den)
    }
}

impl std::ops::Add for Complex64 {
    type Output = Self;
    #[inline]
    fn add(self, rhs: Self) -> Self {
        Self {
            re: self.re + rhs.re,
            im: self.im + rhs.im,
        }
    }
}

impl std::ops::AddAssign for Complex64 {
    #[inline]
    fn add_assign(&mut self, rhs: Self) {
        self.re += rhs.re;
        self.im += rhs.im;
    }
}

impl std::ops::Sub for Complex64 {
    type Output = Self;
    #[inline]
    fn sub(self, rhs: Self) -> Self {
        Self {
            re: self.re - rhs.re,
            im: self.im - rhs.im,
        }
    }
}

impl std::ops::SubAssign for Complex64 {
    #[inline]
    fn sub_assign(&mut self, rhs: Self) {
        self.re -= rhs.re;
        self.im -= rhs.im;
    }
}

impl std::ops::Neg for Complex64 {
    type Output = Self;
    #[inline]
    fn neg(self) -> Self {
        Self {
            re: -self.re,
            im: -self.im,
        }
    }
}

impl std::ops::Mul for Complex64 {
    type Output = Self;
    #[inline]
    fn mul(self, rhs: Self) -> Self {
        Self {
            re: self.re * rhs.re - self.im * rhs.im,
            im: self.re * rhs.im + self.im * rhs.re,
        }
    }
}

impl std::ops::Div for Complex64 {
    type Output = Self;
    #[inline]
    fn div(self, rhs: Self) -> Self {
        self.div_smith(rhs)
    }
}

/// Error-free transformation `TwoSum`: returns `(s, e)` with `s + e == a + b` exactly.
#[inline]
pub fn two_sum(a: f64, b: f64) -> (f64, f64) {
    let s = a + b;
    let v = s - a;
    let e = (a - (s - v)) + (b - v);
    (s, e)
}

/// Error-free transformation `TwoProd` via IEEE-754 FMA: `p + e == a * b` exactly.
#[inline]
pub fn two_prod(a: f64, b: f64) -> (f64, f64) {
    let p = a * b;
    let e = a.mul_add(b, -p);
    (p, e)
}

/// Ogita-Rump-Oishi `Dot2` accumulator for compensated `f64` dot products (106-bit effective mantissa).
#[derive(Debug, Clone, Copy, Default)]
pub struct Dot2Acc {
    sum: f64,
    comp: f64,
}

impl Dot2Acc {
    #[inline]
    pub fn new(init: f64) -> Self {
        Self {
            sum: init,
            comp: 0.0,
        }
    }

    #[inline]
    pub fn add_prod(&mut self, a: f64, b: f64) {
        let (p, pi) = two_prod(a, b);
        let (s, si) = two_sum(self.sum, p);
        self.sum = s;
        self.comp += pi + si;
    }

    #[inline]
    pub fn add_term(&mut self, a: f64) {
        let (s, si) = two_sum(self.sum, a);
        self.sum = s;
        self.comp += si;
    }

    #[inline]
    pub fn finish(self) -> f64 {
        self.sum + self.comp
    }
}

/// Time-domain excitation waveform with exact breakpoint extraction & left/right limit evaluation.
#[derive(Debug, Clone, PartialEq)]
pub enum Waveform {
    Dc(f64),
    Pulse {
        v1: f64,
        v2: f64,
        td: f64,
        tr: f64,
        tf: f64,
        pw: f64,
        per: f64,
    },
    Sine {
        vo: f64,
        va: f64,
        freq_hz: f64,
        td: f64,
        phase_deg: f64,
    },
    /// Piecewise-linear points `(t_k, val_k)` sorted in non-decreasing time.
    /// Repeated timestamps `t_k == t_{k+1}` encode an ideal step jump from `val_k` (left) to `val_{k+1}` (right).
    Pwl(Vec<(f64, f64)>),
}

/// A waveform breakpoint time and whether it has a value discontinuity (requiring 1-step BE restart).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Breakpoint {
    pub time: f64,
    pub discontinuous: bool,
}

/// Maximum explicit breakpoints collected by `collect_breakpoints` before returning an error.
pub const MAX_COLLECTED_BREAKPOINTS: usize = 400_000;

#[inline]
fn pulse_cycle_start(td: f64, per: f64, k: u64) -> f64 {
    if k == 0 || per <= 0.0 {
        td
    } else {
        (k as f64).mul_add(per, td)
    }
}

#[inline]
fn pulse_cycle_edges(td: f64, tr: f64, tf: f64, pw: f64, per: f64, k: u64) -> (f64, f64, f64, f64) {
    let e0 = pulse_cycle_start(td, per, k);
    let tr_p = tr.max(0.0);
    let pw_p = pw.max(0.0);
    let tf_p = tf.max(0.0);
    let e1 = e0 + tr_p;
    let e2 = e0 + (tr_p + pw_p);
    let e3 = e0 + (tr_p + pw_p + tf_p);
    (e0, e1, e2, e3)
}

impl Waveform {
    /// Evaluate waveform at `t`. If `from_left` is true, returns the left limit `f(t-)`;
    /// otherwise returns the right limit `f(t+)`.
    pub fn eval(&self, t: f64, from_left: bool) -> f64 {
        match self {
            Waveform::Dc(v) => *v,
            Waveform::Sine {
                vo,
                va,
                freq_hz,
                td,
                phase_deg,
            } => {
                if t < *td || (from_left && t == *td && *td > 0.0) {
                    vo + va * phase_deg.to_radians().sin()
                } else {
                    let arg = 2.0 * std::f64::consts::PI * freq_hz * (t - td)
                        + phase_deg.to_radians();
                    vo + va * arg.sin()
                }
            }
            Waveform::Pulse {
                v1,
                v2,
                td,
                tr,
                tf,
                pw,
                per,
            } => eval_pulse(*v1, *v2, *td, *tr, *tf, *pw, *per, t, from_left),
            Waveform::Pwl(pts) => eval_pwl(pts, t, from_left),
        }
    }

    /// On-demand `O(1)` / `O(log N)` query for the earliest waveform breakpoint strictly in `(t, t_stop]`.
    pub fn next_breakpoint_after(&self, t: f64, t_stop: f64) -> Option<Breakpoint> {
        if !(t.is_finite() && t_stop.is_finite() && t < t_stop) {
            return None;
        }
        match self {
            Waveform::Dc(_) => None,
            Waveform::Sine { td, .. } => {
                if *td > t && *td <= t_stop {
                    Some(Breakpoint {
                        time: *td,
                        discontinuous: false,
                    })
                } else {
                    None
                }
            }
            Waveform::Pulse {
                v1,
                v2,
                td,
                tr,
                tf,
                pw,
                per,
            } => {
                let tr_p = tr.max(0.0);
                let pw_p = pw.max(0.0);
                let tf_p = tf.max(0.0);
                let per_p = per.max(0.0);
                let has_amp = (v2 - v1).abs() > 0.0;

                let mut k_start: u64 = if per_p > 0.0 && t > *td {
                    let est = ((t - *td) / per_p).floor();
                    if !est.is_finite() || est <= 0.0 {
                        0
                    } else if est >= (u64::MAX - 3) as f64 {
                        u64::MAX - 3
                    } else {
                        est as u64
                    }
                } else {
                    0
                };
                if per_p > 0.0 {
                    while k_start > 0 && t < pulse_cycle_start(*td, per_p, k_start) {
                        k_start -= 1;
                    }
                    while k_start < u64::MAX - 2 && t >= pulse_cycle_start(*td, per_p, k_start + 1) {
                        k_start += 1;
                    }
                }
                let k_end = if per_p > 0.0 {
                    k_start.saturating_add(1)
                } else {
                    0
                };
                let mut best: Option<Breakpoint> = None;
                let mut consider = |time: f64, disc: bool| {
                    if !(time > t && time <= t_stop) {
                        return;
                    }
                    match best {
                        None => {
                            best = Some(Breakpoint {
                                time,
                                discontinuous: disc,
                            });
                        }
                        Some(ref mut b) => {
                            if time < b.time {
                                *b = Breakpoint {
                                    time,
                                    discontinuous: disc,
                                };
                            } else if time == b.time {
                                b.discontinuous |= disc;
                            }
                        }
                    }
                };
                for k in k_start..=k_end {
                    let (e0, e1, e2, e3) = pulse_cycle_edges(*td, tr_p, tf_p, pw_p, per_p, k);
                    if e0 > t_stop {
                        break;
                    }
                    let cyc_lim = if per_p > 0.0 {
                        pulse_cycle_start(*td, per_p, k + 1)
                    } else {
                        f64::INFINITY
                    };
                    let e0_disc = has_amp
                        && (tr_p == 0.0
                            || (k > 0 && eval_pulse(*v1, *v2, *td, tr_p, tf_p, pw_p, per_p, e0, true)
                                != eval_pulse(*v1, *v2, *td, tr_p, tf_p, pw_p, per_p, e0, false)));
                    consider(e0, e0_disc);
                    if tr_p > 0.0 && e1 < cyc_lim {
                        consider(e1, false);
                    }
                    if e2 < cyc_lim {
                        consider(e2, has_amp && tf_p == 0.0);
                    }
                    if tf_p > 0.0 && e3 < cyc_lim {
                        consider(e3, false);
                    }
                }
                best
            }
            Waveform::Pwl(pts) => {
                if pts.is_empty() {
                    return None;
                }
                // Binary search for the first point strictly after `t`.
                let idx = pts.partition_point(|&(tk, _)| tk <= t);
                if idx >= pts.len() {
                    return None;
                }
                let t_hit = pts[idx].0;
                if t_hit > t_stop {
                    return None;
                }
                let v_first = pts[idx].1;
                let mut v_last = v_first;
                let mut j = idx + 1;
                while j < pts.len() && pts[j].0 == t_hit {
                    v_last = pts[j].1;
                    j += 1;
                }
                Some(Breakpoint {
                    time: t_hit,
                    discontinuous: (v_last - v_first).abs() > 0.0,
                })
            }
        }
    }

    /// Collect all breakpoints within `[0.0, t_stop]`, returning an explicit error if the event budget is exceeded.
    pub fn collect_breakpoints(
        &self,
        t_stop: f64,
        out: &mut Vec<Breakpoint>,
    ) -> Result<(), MnaError> {
        if !(t_stop.is_finite() && t_stop >= 0.0) {
            return Err(MnaError::InvalidConfig(
                "collect_breakpoints requires finite t_stop >= 0".to_string(),
            ));
        }
        match self {
            Waveform::Dc(_) => Ok(()),
            Waveform::Sine { td, .. } => {
                if *td > 0.0 && *td <= t_stop {
                    out.push(Breakpoint {
                        time: *td,
                        discontinuous: false,
                    });
                }
                Ok(())
            }
            Waveform::Pulse {
                v1,
                v2,
                td,
                tr,
                tf,
                pw,
                per,
            } => {
                let tr_p = tr.max(0.0);
                let pw_p = pw.max(0.0);
                let tf_p = tf.max(0.0);
                let per_p = per.max(0.0);
                let has_amp = (v2 - v1).abs() > 0.0;
                if *td > t_stop {
                    return Ok(());
                }
                let total_cycles: u64 = if per_p > 0.0 {
                    let c = ((t_stop - *td).max(0.0) / per_p).floor();
                    if !c.is_finite() || c > (MAX_COLLECTED_BREAKPOINTS as f64) {
                        return Err(MnaError::InvalidConfig(format!(
                            "pulse waveform cycle count exceeds breakpoint budget ({MAX_COLLECTED_BREAKPOINTS}) over t_stop={t_stop:.6e}"
                        )));
                    }
                    (c as u64) + 1
                } else {
                    1
                };
                for k in 0..total_cycles {
                    let (e0, e1, e2, e3) = pulse_cycle_edges(*td, tr_p, tf_p, pw_p, per_p, k);
                    if e0 > t_stop {
                        break;
                    }
                    let cyc_lim = if per_p > 0.0 {
                        pulse_cycle_start(*td, per_p, k + 1)
                    } else {
                        f64::INFINITY
                    };
                    if e0 >= 0.0 && e0 <= t_stop {
                        out.push(Breakpoint {
                            time: e0,
                            discontinuous: has_amp && tr_p == 0.0,
                        });
                    }
                    if tr_p > 0.0 && e1 >= 0.0 && e1 <= t_stop && e1 < cyc_lim {
                        out.push(Breakpoint {
                            time: e1,
                            discontinuous: false,
                        });
                    }
                    if e2 >= 0.0 && e2 <= t_stop && e2 < cyc_lim {
                        out.push(Breakpoint {
                            time: e2,
                            discontinuous: has_amp && tf_p == 0.0,
                        });
                    }
                    if tf_p > 0.0 && e3 >= 0.0 && e3 <= t_stop && e3 < cyc_lim {
                        out.push(Breakpoint {
                            time: e3,
                            discontinuous: false,
                        });
                    }
                    if out.len() > MAX_COLLECTED_BREAKPOINTS {
                        return Err(MnaError::InvalidConfig(format!(
                            "waveform breakpoint count exceeded budget ({MAX_COLLECTED_BREAKPOINTS})"
                        )));
                    }
                }
                Ok(())
            }
            Waveform::Pwl(pts) => {
                let mut i = 0usize;
                while i < pts.len() {
                    let t0 = pts[i].0;
                    let v_first = pts[i].1;
                    let mut v_last = v_first;
                    let mut j = i + 1;
                    while j < pts.len() && pts[j].0 == t0 {
                        v_last = pts[j].1;
                        j += 1;
                    }
                    let disc = (v_last - v_first).abs() > 0.0;
                    if t0 >= 0.0 && t0 <= t_stop && (t0 > 0.0 || disc) {
                        out.push(Breakpoint {
                            time: t0,
                            discontinuous: disc,
                        });
                        if out.len() > MAX_COLLECTED_BREAKPOINTS {
                            return Err(MnaError::InvalidConfig(format!(
                                "PWL breakpoint count exceeded budget ({MAX_COLLECTED_BREAKPOINTS})"
                            )));
                        }
                    }
                    i = j;
                }
                Ok(())
            }
        }
    }
}

fn eval_pulse_in_cycle(
    v1: f64,
    v2: f64,
    tr: f64,
    tf: f64,
    pw: f64,
    e0: f64,
    e1: f64,
    e2: f64,
    e3: f64,
    t: f64,
    from_left: bool,
) -> f64 {
    if t < e0 {
        return v1;
    }
    if t == e0 {
        if from_left {
            return v1;
        }
        if tr > 0.0 {
            return v1;
        }
        return if pw > 0.0 || tf > 0.0 { v2 } else { v1 };
    }
    if tr > 0.0 && t < e1 {
        let frac = ((t - e0) / (e1 - e0)).clamp(0.0, 1.0);
        return v1 + (v2 - v1) * frac;
    }
    if t < e2 {
        return v2;
    }
    if t == e2 {
        if from_left {
            return v2;
        }
        if tf > 0.0 {
            return v2;
        }
        return v1;
    }
    if tf > 0.0 && t < e3 {
        let frac = ((t - e2) / (e3 - e2)).clamp(0.0, 1.0);
        return v2 + (v1 - v2) * frac;
    }
    v1
}

fn eval_pulse(
    v1: f64,
    v2: f64,
    td: f64,
    tr: f64,
    tf: f64,
    pw: f64,
    per: f64,
    t: f64,
    from_left: bool,
) -> f64 {
    if t < td || (from_left && t == td) {
        return v1;
    }
    let tr_p = tr.max(0.0);
    let pw_p = pw.max(0.0);
    let tf_p = tf.max(0.0);
    let per_p = per.max(0.0);
    let mut k: u64 = if per_p > 0.0 {
        let est = ((t - td) / per_p).floor();
        if !est.is_finite() || est <= 0.0 {
            0
        } else if est >= (u64::MAX - 2) as f64 {
            u64::MAX - 2
        } else {
            est as u64
        }
    } else {
        0
    };
    if per_p > 0.0 {
        while k > 0 && t < pulse_cycle_start(td, per_p, k) {
            k -= 1;
        }
        while k < u64::MAX - 1 && t >= pulse_cycle_start(td, per_p, k + 1) {
            k += 1;
        }
    }
    let (e0, e1, e2, e3) = if from_left && k > 0 && t == pulse_cycle_start(td, per_p, k) {
        pulse_cycle_edges(td, tr_p, tf_p, pw_p, per_p, k - 1)
    } else {
        pulse_cycle_edges(td, tr_p, tf_p, pw_p, per_p, k)
    };
    eval_pulse_in_cycle(v1, v2, tr_p, tf_p, pw_p, e0, e1, e2, e3, t, from_left)
}

fn eval_pwl(pts: &[(f64, f64)], t: f64, from_left: bool) -> f64 {
    let n = pts.len();
    if n == 0 {
        return 0.0;
    }
    if t < pts[0].0 {
        return pts[0].1;
    }
    if t > pts[n - 1].0 {
        return pts[n - 1].1;
    }
    // Locate first point with time >= t.
    let lo = pts.partition_point(|&(tk, _)| tk < t);
    if lo < n && pts[lo].0 == t {
        if from_left {
            return pts[lo].1;
        }
        let mut hi = lo;
        while hi + 1 < n && pts[hi + 1].0 == t {
            hi += 1;
        }
        return pts[hi].1;
    }
    // Otherwise pts[lo - 1].0 < t < pts[lo].0 strictly: continuous linear ramp.
    if lo == 0 {
        return pts[0].1;
    }
    let (t0, v0) = pts[lo - 1];
    let (t1, v1) = pts[lo];
    let frac = ((t - t0) / (t1 - t0)).clamp(0.0, 1.0);
    v0 + frac * (v1 - v0)
}

/// Optional explicit control-path requirement for strict `2604.20475` Assumption 3 checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlPathHint {
    Auto,
    /// Require an independent voltage source path (`Ic1`).
    RequireVsPath,
    /// Require a `C-Vs` path (`Ic2`).
    RequireCVsPath,
    /// Require a `C-Vs-Vc` path (`Ic3`).
    RequireCVPath,
}

/// Linear & parasitic board-level circuit elements.
#[derive(Debug, Clone, PartialEq)]
pub enum Element {
    Resistor {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        resistance_ohm: f64,
    },
    Capacitor {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        capacitance_f: f64,
        esr_ohm: f64,
        esl_h: f64,
        v_init: Option<f64>,
    },
    Inductor {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        inductance_h: f64,
        dcr_ohm: f64,
        c_par_f: f64,
        /// Optional AC quality factor `Q` modeling frequency-dependent series loss `R_L(w) = dcr + w*L/Q` (0.0 => lossless Q=inf).
        q_factor: f64,
        i_init: Option<f64>,
    },
    /// Mutual inductance `M = k * sqrt(L1 * L2)`, requiring `|k| < 1` and positive-definite coupling matrix.
    MutualInductance {
        id: String,
        l1_id: String,
        l2_id: String,
        coupling_k: f64,
    },
    VoltageSource {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        dc: f64,
        ac: Complex64,
        tran: Waveform,
    },
    CurrentSource {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        dc: f64,
        ac: Complex64,
        tran: Waveform,
    },
    Vccs {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        ctrl_pos: NodeId,
        ctrl_neg: NodeId,
        gm_s: f64,
    },
    Vcvs {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        ctrl_pos: NodeId,
        ctrl_neg: NodeId,
        gain: f64,
    },
    Cccs {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        ctrl_elem_id: String,
        gain: f64,
    },
    Ccvs {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
        ctrl_elem_id: String,
        rm_ohm: f64,
    },
    /// Ideal zero-volt bridge/short represented as an explicit branch current constraint (never a giant conductance).
    IdealWire {
        id: String,
        n_pos: NodeId,
        n_neg: NodeId,
    },
}

impl Element {
    pub fn id(&self) -> &str {
        match self {
            Element::Resistor { id, .. }
            | Element::Capacitor { id, .. }
            | Element::Inductor { id, .. }
            | Element::MutualInductance { id, .. }
            | Element::VoltageSource { id, .. }
            | Element::CurrentSource { id, .. }
            | Element::Vccs { id, .. }
            | Element::Vcvs { id, .. }
            | Element::Cccs { id, .. }
            | Element::Ccvs { id, .. }
            | Element::IdealWire { id, .. } => id,
        }
    }

    pub fn simple_cap(id: impl Into<String>, n_pos: NodeId, n_neg: NodeId, c_f: f64) -> Self {
        Element::Capacitor {
            id: id.into(),
            n_pos,
            n_neg,
            capacitance_f: c_f,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: None,
        }
    }

    pub fn simple_ind(id: impl Into<String>, n_pos: NodeId, n_neg: NodeId, l_h: f64) -> Self {
        Element::Inductor {
            id: id.into(),
            n_pos,
            n_neg,
            inductance_h: l_h,
            dcr_ohm: 0.0,
            c_par_f: 0.0,
            q_factor: 0.0,
            i_init: None,
        }
    }
}

/// Explicit policy for DC floating capacitor islands (NEVER silently fake-pass!).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum GminPolicy {
    /// Default: hard-reject any DC-floating island (pure C-cutset) with `CapacitorCutset`.
    StrictError,
    /// Opt-in: shunt isolated DC islands to GND with `gmin_s` (e.g. `1e-12 S`) and log in diagnostics/warnings.
    DcIslandShunt(f64),
}

impl Default for GminPolicy {
    fn default() -> Self {
        Self::StrictError
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnalysisKind {
    Dc,
    Ac,
    Transient,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransientMethod {
    TrBdf2,
    Trapezoidal,
    BackwardEuler,
}

/// Canonical error codes covering all topology, Index-2, and numerical failure modes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MnaErrorCode {
    NoGround,
    InvalidParam,
    InvalidMutualCoupling,
    FloatIsland,
    VoltageLoop,
    CapacitorVoltageLoop,
    InductorVoltageDcLoop,
    CapacitorCutset,
    CurrentCutset,
    CtrlVCvLoop,
    CtrlLICutsetIndex2,
    CtrlPathUnsat,
    CtrlDepUnsupported,
    StructuralRank,
    NonFiniteStamp,
    ZeroPivot,
    NearSingular,
    ResidualTooLarge,
    TimestepUnderflow,
    InconsistentInitialCondition,
    ScaleOverflow,
    MemoryBudgetExceeded,
    NonlinearDidNotConverge,
}

impl MnaErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoGround => "MNA_NO_GROUND",
            Self::InvalidParam => "MNA_INVALID_PARAM",
            Self::InvalidMutualCoupling => "MNA_INVALID_MUTUAL_COUPLING",
            Self::FloatIsland => "MNA_FLOAT_ISLAND",
            Self::VoltageLoop => "MNA_V_LOOP",
            Self::CapacitorVoltageLoop => "MNA_CV_LOOP",
            Self::InductorVoltageDcLoop => "MNA_LV_DC_LOOP",
            Self::CapacitorCutset => "MNA_C_CUTSET",
            Self::CurrentCutset => "MNA_I_CUTSET",
            Self::CtrlVCvLoop => "MNA_CTRL_V_CV_LOOP",
            Self::CtrlLICutsetIndex2 => "MNA_LI_CUTSET_INDEX2",
            Self::CtrlPathUnsat => "MNA_CTRL_PATH_UNSAT",
            Self::CtrlDepUnsupported => "MNA_CTRL_DEP_UNSUPPORTED",
            Self::StructuralRank => "MNA_STRUCTURAL_RANK",
            Self::NonFiniteStamp => "MNA_NONFINITE_STAMP",
            Self::ZeroPivot => "MNA_ZERO_PIVOT",
            Self::NearSingular => "MNA_NEAR_SINGULAR",
            Self::ResidualTooLarge => "MNA_RESIDUAL",
            Self::TimestepUnderflow => "MNA_TIMESTEP_UNDERFLOW",
            Self::InconsistentInitialCondition => "MNA_INCONSISTENT_IC",
            Self::ScaleOverflow => "MNA_SCALE_OVERFLOW",
            Self::MemoryBudgetExceeded => "MNA_MEMORY_BUDGET",
            Self::NonlinearDidNotConverge => "MNA_NONLINEAR_DIVERGED",
        }
    }
}

/// Structured topology / Index-2 error with explicit witness nodes and branches.
#[derive(Debug, Clone, PartialEq)]
pub struct TopologyError {
    pub code: MnaErrorCode,
    pub nodes: Vec<NodeId>,
    pub branches: Vec<String>,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TopologyWarning {
    Index2CapVoltageLoop { elem_ids: Vec<String> },
    Index2InductorCurrentCutset { nodes: Vec<NodeId>, elem_ids: Vec<String> },
    ControlledSourceSensesVsCurrent { elem_id: String, vs_id: String },
    DcGminShuntApplied { nodes: Vec<NodeId>, gmin_s: f64 },
}

impl fmt::Display for TopologyWarning {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TopologyWarning::Index2CapVoltageLoop { elem_ids } => {
                write!(f, "index2_cv_loop: branches={}", elem_ids.join(","))
            }
            TopologyWarning::Index2InductorCurrentCutset { nodes, elem_ids } => {
                let ns: Vec<String> = nodes.iter().map(|n| n.0.to_string()).collect();
                write!(
                    f,
                    "index2_li_cutset: nodes={} branches={}",
                    ns.join(","),
                    elem_ids.join(",")
                )
            }
            TopologyWarning::ControlledSourceSensesVsCurrent { elem_id, vs_id } => {
                write!(f, "ctrl_senses_vs_current: elem={elem_id} target={vs_id}")
            }
            TopologyWarning::DcGminShuntApplied { nodes, gmin_s } => {
                let ns: Vec<String> = nodes.iter().map(|n| n.0.to_string()).collect();
                write!(f, "dc_gmin_shunt: nodes={} gmin_s={gmin_s:e}", ns.join(","))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum MnaError {
    Topology {
        primary: TopologyError,
        all_errors: Vec<TopologyError>,
    },
    NonFiniteStamp {
        row: usize,
        col: usize,
    },
    ZeroPivot {
        pivot_idx: usize,
        abs_pivot: f64,
    },
    NearSingular {
        pivot_idx: usize,
        min_pivot: f64,
        max_pivot: f64,
        growth: f64,
    },
    ResidualTooLarge {
        residual_inf: f64,
        skeel_bwd_err: f64,
        tolerance: f64,
    },
    TimestepUnderflow {
        t: f64,
        h: f64,
    },
    StepTooSmall {
        t: f64,
        h: f64,
        eta: f64,
        worst_var: usize,
    },
    InconsistentInitialCondition {
        detail: String,
        witness: Vec<String>,
    },
    ScaleOverflow {
        detail: String,
    },
    MemoryBudgetExceeded {
        requested_bytes: usize,
        budget_bytes: usize,
        context: String,
    },
    InvalidConfig(String),
    NonlinearDidNotConverge {
        iters: usize,
        max_delta: f64,
    },
}

impl MnaError {
    pub fn code(&self) -> MnaErrorCode {
        match self {
            MnaError::Topology { primary, .. } => primary.code,
            MnaError::NonFiniteStamp { .. } => MnaErrorCode::NonFiniteStamp,
            MnaError::ZeroPivot { .. } => MnaErrorCode::ZeroPivot,
            MnaError::NearSingular { .. } => MnaErrorCode::NearSingular,
            MnaError::ResidualTooLarge { .. } => MnaErrorCode::ResidualTooLarge,
            MnaError::TimestepUnderflow { .. } | MnaError::StepTooSmall { .. } => {
                MnaErrorCode::TimestepUnderflow
            }
            MnaError::InconsistentInitialCondition { .. } => {
                MnaErrorCode::InconsistentInitialCondition
            }
            MnaError::ScaleOverflow { .. } => MnaErrorCode::ScaleOverflow,
            MnaError::MemoryBudgetExceeded { .. } => MnaErrorCode::MemoryBudgetExceeded,
            MnaError::InvalidConfig(_) => MnaErrorCode::InvalidParam,
            MnaError::NonlinearDidNotConverge { .. } => MnaErrorCode::NonlinearDidNotConverge,
        }
    }

    pub fn witness_branches(&self) -> &[String] {
        match self {
            MnaError::Topology { primary, .. } => &primary.branches,
            MnaError::InconsistentInitialCondition { witness, .. } => witness,
            _ => &[],
        }
    }
}

impl fmt::Display for MnaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MnaError::Topology { primary, .. } => write!(
                f,
                "{}: {} (nodes={:?}, branches={:?})",
                primary.code.as_str(),
                primary.detail,
                primary.nodes,
                primary.branches
            ),
            MnaError::NonFiniteStamp { row, col } => {
                write!(f, "MNA_NONFINITE_STAMP at ({row}, {col})")
            }
            MnaError::ZeroPivot {
                pivot_idx,
                abs_pivot,
            } => write!(
                f,
                "MNA_ZERO_PIVOT at step {pivot_idx} (|p|={abs_pivot:.3e})"
            ),
            MnaError::NearSingular {
                pivot_idx,
                min_pivot,
                max_pivot,
                growth,
            } => write!(
                f,
                "MNA_NEAR_SINGULAR at step {pivot_idx} (min={min_pivot:.3e}, max={max_pivot:.3e}, growth={growth:.3e})"
            ),
            MnaError::ResidualTooLarge {
                residual_inf,
                skeel_bwd_err,
                tolerance,
            } => write!(
                f,
                "MNA_RESIDUAL (res_inf={residual_inf:.3e}, skeel={skeel_bwd_err:.3e}, tol={tolerance:.3e})"
            ),
            MnaError::TimestepUnderflow { t, h } => {
                write!(f, "MNA_TIMESTEP_UNDERFLOW at t={t:.6e}, h={h:.3e}")
            }
            MnaError::StepTooSmall {
                t,
                h,
                eta,
                worst_var,
            } => write!(
                f,
                "MNA_TIMESTEP_UNDERFLOW (StepTooSmall at t={t:.6e}, h={h:.3e}, eta={eta:.3e}, worst_var={worst_var})"
            ),
            MnaError::InconsistentInitialCondition { detail, witness } => write!(
                f,
                "MNA_INCONSISTENT_IC: {detail} (witness={witness:?})"
            ),
            MnaError::ScaleOverflow { detail } => write!(f, "MNA_SCALE_OVERFLOW: {detail}"),
            MnaError::MemoryBudgetExceeded {
                requested_bytes,
                budget_bytes,
                context,
            } => write!(
                f,
                "MNA_MEMORY_BUDGET: {context} requires {requested_bytes} bytes > budget {budget_bytes} bytes"
            ),
            MnaError::InvalidConfig(msg) => write!(f, "MNA_INVALID_PARAM: {msg}"),
            MnaError::NonlinearDidNotConverge { iters, max_delta } => write!(
                f,
                "MNA_NONLINEAR_DIVERGED after {iters} iters (max_delta={max_delta:.3e})"
            ),
        }
    }
}

impl Error for MnaError {}

/// Mandatory honest engineering disclosure carried by all MNA verification results.
#[derive(Debug, Clone, PartialEq)]
pub struct ScopeEvidence {
    pub scope_limitations: Vec<String>,
    pub missing_evidence: Vec<String>,
}

impl ScopeEvidence {
    pub fn default_linear(missing_evidence: Vec<String>) -> Self {
        Self {
            scope_limitations: LINEAR_MNA_SCOPE_LIMITATIONS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            missing_evidence,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LinearSolverConfig {
    pub sparse_threshold: usize,
    pub ruiz_max_iters: usize,
    pub pivot_threshold: f64,
    pub pivot_relative: f64,
    pub singularity_tol: f64,
    pub residual_tol: f64,
    pub ir_max_steps: usize,
    pub backend: SolverBackend,
}

impl Default for LinearSolverConfig {
    fn default() -> Self {
        Self {
            sparse_threshold: SPARSE_THRESHOLD,
            ruiz_max_iters: 10,
            pivot_threshold: 0.01,
            pivot_relative: 1e-12,
            singularity_tol: 1e-13,
            residual_tol: 1e-9,
            ir_max_steps: 2,
            backend: SolverBackend::Auto,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TransientConfig {
    pub t_stop: f64,
    pub h_init: f64,
    pub h_min: f64,
    pub h_max: f64,
    pub method: TransientMethod,
    pub fixed_step: bool,
    pub be_startup_steps: usize,
    pub reltol: f64,
    pub vntol: f64,
    pub abstol: f64,
    pub chgtol: f64,
    pub use_dc_op_init: bool,
    pub max_steps: usize,
    pub out_stride: usize,
    pub max_memory_bytes: usize,
    pub solver: LinearSolverConfig,
}

impl Default for TransientConfig {
    fn default() -> Self {
        Self {
            t_stop: 1e-3,
            h_init: 1e-6,
            h_min: 1e-15,
            h_max: 1e-4,
            method: TransientMethod::TrBdf2,
            fixed_step: false,
            be_startup_steps: 1,
            reltol: 1e-3,
            vntol: 1e-6,
            abstol: 1e-12,
            chgtol: 1e-14,
            use_dc_op_init: true,
            max_steps: 500_000,
            out_stride: 1,
            max_memory_bytes: DEFAULT_MAX_TRANSIENT_MEMORY_BYTES,
            solver: LinearSolverConfig::default(),
        }
    }
}

// ---------------------------------------------------------------------------
// Phase-2 Nonlinear Extension Hooks (Companion Linearization + Nagel `pnjlim`)
// ---------------------------------------------------------------------------

/// Context passed into nonlinear devices during each Newton iteration.
#[derive(Debug, Clone, Copy)]
pub struct StampContext {
    pub is_transient: bool,
    /// Integration factor `alpha = 1/(d*h)` for TR-BDF2, `1/h` for BE, `0.0` for DC.
    pub alpha_dt: f64,
    /// Dynamic Gmin stepping conductance injected across junctions (`0.0` at final converged step).
    pub gmin_step: f64,
    /// Thermal voltage `V_t = kT/q` (default `0.02585199 V` at 300 K).
    pub vt: f64,
}

impl Default for StampContext {
    fn default() -> Self {
        Self {
            is_transient: false,
            alpha_dt: 0.0,
            gmin_step: 0.0,
            vt: 0.02585199,
        }
    }
}

/// Write-only sink abstracting Dense and CSC Jacobian/RHS accumulation for Phase-2 nonlinear devices.
pub trait StampSink {
    fn add_mat(&mut self, row: usize, col: usize, val: f64);
    fn add_rhs(&mut self, row: usize, val: f64);
}

/// Phase-2 nonlinear device hook (Diode, MOSFET, BJT, Zener, Ideal Switch).
pub trait NonlinearDevice {
    fn register_pattern(&self, pattern: &mut Vec<(usize, usize)>);
    fn limit_step(&mut self, x_old: &[f64], x_new: &mut [f64], ctx: &StampContext) -> bool;
    fn stamp_newton(&self, x_k: &[f64], ctx: &StampContext, sink: &mut dyn StampSink);
    fn is_converged(&self, x_old: &[f64], x_new: &[f64], reltol: f64, abstol: f64) -> bool;
}

/// Nagel (1975) §5.6 Eq. (5.23) Colon junction voltage limiting (`pnjlim`) for PN diodes / BJT junctions.
/// Prevents `exp(v / (n*Vt))` overflow while preserving quadratic Newton convergence near the root.
pub fn pnjlim(v_new: f64, v_old: f64, vt: f64, v_crit: f64) -> (f64, bool) {
    if v_new > v_crit && (v_new - v_old).abs() > 2.0 * vt {
        let v_lim = if v_old > 0.0 {
            let arg = 1.0 + (v_new - v_old) / vt;
            if arg > 0.0 {
                v_old + vt * arg.ln()
            } else {
                v_crit
            }
        } else {
            vt * (v_new / vt).ln()
        };
        (v_lim, true)
    } else {
        (v_new, false)
    }
}
