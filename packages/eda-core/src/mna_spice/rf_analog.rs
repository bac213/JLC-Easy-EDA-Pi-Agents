//! RF & Analog physics verification engines built on the pure safe-Rust MNA core:
//! - 2-port S-parameters (`solve_sparam2`: single LU + 2 RHS per frequency, finite-Q loss)
//! - PDN driving-point impedance (`solve_pdn_z11`: SRF valley & anti-resonance peak detection)
//! - Tian (2001) bidirectional loop gain (`solve_tian_ac`: single LU + 2 RHS, strict `-I_Vinj`)
//! - Transient step overshoot & 12-bit / 16-bit 0.5-LSB settling statistics (`SLYT701` / `SLAA571A`).

use std::collections::BTreeSet;

use crate::mna_spice::solver::LinearFactor;
use crate::mna_spice::transient::{compile_circuit, CompiledMna, TransientSample};
use crate::mna_spice::{
    AnalysisKind, Complex64, Element, GminPolicy, LinearSolverConfig, MnaError, NodeId,
    ScopeEvidence, TopologyWarning, Waveform,
};

fn collect_external_nodes(elements: &[Element]) -> BTreeSet<NodeId> {
    let mut nodes = BTreeSet::new();
    for e in elements {
        match e {
            Element::Resistor { n_pos, n_neg, .. }
            | Element::Capacitor { n_pos, n_neg, .. }
            | Element::Inductor { n_pos, n_neg, .. }
            | Element::VoltageSource { n_pos, n_neg, .. }
            | Element::CurrentSource { n_pos, n_neg, .. }
            | Element::Cccs { n_pos, n_neg, .. }
            | Element::Ccvs { n_pos, n_neg, .. }
            | Element::IdealWire { n_pos, n_neg, .. } => {
                nodes.insert(*n_pos);
                nodes.insert(*n_neg);
            }
            Element::Vccs {
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                ..
            }
            | Element::Vcvs {
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                ..
            } => {
                nodes.insert(*n_pos);
                nodes.insert(*n_neg);
                nodes.insert(*ctrl_pos);
                nodes.insert(*ctrl_neg);
            }
            Element::MutualInductance { .. } => {}
        }
    }
    nodes
}

fn alloc_unique_elem_id(elements: &[Element], base: &str) -> String {
    let existing: BTreeSet<&str> = elements.iter().map(|e| e.id()).collect();
    if !existing.contains(base) {
        return base.to_string();
    }
    let mut idx = 1usize;
    loop {
        let cand = format!("{base}_{idx}");
        if !existing.contains(cand.as_str()) {
            return cand;
        }
        idx += 1;
    }
}

fn validate_port_spec(
    external_nodes: &BTreeSet<NodeId>,
    port: PortSpec,
    label: &str,
    require_positive_z0: bool,
) -> Result<(), MnaError> {
    if require_positive_z0 {
        if !(port.z0_ohm.is_finite() && port.z0_ohm > 0.0) {
            return Err(MnaError::InvalidConfig(format!(
                "{label} z0_ohm must be finite and > 0"
            )));
        }
    } else if !(port.z0_ohm.is_finite() && port.z0_ohm >= 0.0) {
        return Err(MnaError::InvalidConfig(format!(
            "{label} z0_ohm must be finite and >= 0"
        )));
    }
    if port.n_pos == port.n_neg {
        return Err(MnaError::InvalidConfig(format!(
            "{label} positive and negative terminals must be distinct (both NodeId({}))",
            port.n_pos.0
        )));
    }
    if port.n_pos != NodeId::GND && !external_nodes.contains(&port.n_pos) {
        return Err(MnaError::InvalidConfig(format!(
            "{label} positive terminal NodeId({}) does not exist in original circuit",
            port.n_pos.0
        )));
    }
    if port.n_neg != NodeId::GND && !external_nodes.contains(&port.n_neg) {
        return Err(MnaError::InvalidConfig(format!(
            "{label} negative terminal NodeId({}) does not exist in original circuit",
            port.n_neg.0
        )));
    }
    Ok(())
}

fn validate_rf_freqs(freqs_hz: &[f64]) -> Result<(), MnaError> {
    if freqs_hz.is_empty() {
        return Err(MnaError::InvalidConfig(
            "freqs_hz must not be empty".to_string(),
        ));
    }
    let mut prev = f64::NEG_INFINITY;
    for (idx, &f) in freqs_hz.iter().enumerate() {
        if !(f.is_finite() && f > 0.0) {
            return Err(MnaError::InvalidConfig(format!(
                "RF frequency at index {idx} must be finite and > 0, got {f}"
            )));
        }
        let omega = 2.0 * std::f64::consts::PI * f;
        if !omega.is_finite() {
            return Err(MnaError::InvalidConfig(format!(
                "RF angular frequency overflow at index {idx} (freq={f:e} Hz)"
            )));
        }
        if idx > 0 && !(f > prev) {
            return Err(MnaError::InvalidConfig(format!(
                "RF frequencies must be strictly increasing (index {idx}: {f:e} <= {prev:e})"
            )));
        }
        prev = f;
    }
    Ok(())
}

/// Generate `n_pts` logarithmically spaced frequency points from `f_start_hz` to `f_stop_hz`
/// using overflow-safe log-space interpolation.
pub fn logspace_hz(f_start_hz: f64, f_stop_hz: f64, n_pts: usize) -> Result<Vec<f64>, MnaError> {
    if !(f_start_hz.is_finite()
        && f_start_hz > 0.0
        && f_stop_hz.is_finite()
        && f_stop_hz >= f_start_hz)
        || n_pts == 0
    {
        return Err(MnaError::InvalidConfig(
            "logspace_hz requires 0 < f_start <= f_stop and n_pts >= 1".to_string(),
        ));
    }
    if !(2.0 * std::f64::consts::PI * f_stop_hz).is_finite() {
        return Err(MnaError::InvalidConfig(format!(
            "logspace_hz f_stop_hz={f_stop_hz:e} overflows angular frequency 2*pi*f"
        )));
    }
    if n_pts == 1 {
        return Ok(vec![f_start_hz]);
    }
    if f_stop_hz <= f_start_hz {
        return Err(MnaError::InvalidConfig(
            "logspace_hz with n_pts > 1 requires f_stop_hz > f_start_hz".to_string(),
        ));
    }
    let ln_start = f_start_hz.ln();
    let ln_stop = f_stop_hz.ln();
    let denom = (n_pts - 1) as f64;
    let mut freqs = Vec::with_capacity(n_pts);
    for i in 0..n_pts {
        let f = if i == 0 {
            f_start_hz
        } else if i == n_pts - 1 {
            f_stop_hz
        } else {
            let t = (i as f64) / denom;
            (ln_start + t * (ln_stop - ln_start)).exp()
        };
        if !(f.is_finite() && f > 0.0 && (2.0 * std::f64::consts::PI * f).is_finite()) {
            return Err(MnaError::InvalidConfig(format!(
                "logspace_hz generated non-finite/out-of-range frequency at index {i}: {f}"
            )));
        }
        if let Some(&prev) = freqs.last() {
            if !(f > prev) {
                return Err(MnaError::InvalidConfig(format!(
                    "logspace_hz cannot represent {n_pts} distinct f64 points in [{f_start_hz:e}, {f_stop_hz:e}]"
                )));
            }
        }
        freqs.push(f);
    }
    Ok(freqs)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PortSpec {
    pub n_pos: NodeId,
    pub n_neg: NodeId,
    pub z0_ohm: f64,
}

#[derive(Debug, Clone)]
pub struct SParam2Point {
    pub freq_hz: f64,
    pub s11: Complex64,
    pub s21: Complex64,
    pub s12: Complex64,
    pub s22: Complex64,
}

#[derive(Debug, Clone)]
pub struct SParam2Result {
    pub points: Vec<SParam2Point>,
    pub has_f_lo: bool,
    pub has_f_hi: bool,
    pub f_lo_hz: f64,
    pub f_hi_hz: f64,
    pub f0_hz: f64,
    pub bw_3db_hz: f64,
    pub il_min_db: f64,
    pub il_f0_db: f64,
    pub s11_f0_db: f64,
    pub ripple_db: f64,
    pub factor_count: usize,
    pub solve_count: usize,
    pub warnings: Vec<TopologyWarning>,
    pub evidence: ScopeEvidence,
}

fn eval_sparam_at_freq(
    mna: &CompiledMna,
    p1: PortSpec,
    p2: PortSpec,
    p1_pos: Option<usize>,
    p1_neg: Option<usize>,
    p2_pos: Option<usize>,
    p2_neg: Option<usize>,
    freq_hz: f64,
    cfg: &LinearSolverConfig,
) -> Result<SParam2Point, MnaError> {
    let mat = mna.build_ac_matrix(freq_hz)?;
    let factor = LinearFactor::factor_csc(&mat, cfg)?;

    let mut rhs1 = vec![Complex64::ZERO; mna.dim];
    let i1 = Complex64::from_real(2.0 / p1.z0_ohm);
    if let Some(i) = p1_pos {
        rhs1[i] += i1;
    }
    if let Some(i) = p1_neg {
        rhs1[i] -= i1;
    }
    let (x1, _) = factor.solve(&rhs1, cfg)?;

    let mut rhs2 = vec![Complex64::ZERO; mna.dim];
    let i2 = Complex64::from_real(2.0 / p2.z0_ohm);
    if let Some(i) = p2_pos {
        rhs2[i] += i2;
    }
    if let Some(i) = p2_neg {
        rhs2[i] -= i2;
    }
    let (x2, _) = factor.solve(&rhs2, cfg)?;

    let diff_v = |x: &[Complex64], vp_idx: Option<usize>, vn_idx: Option<usize>| -> Complex64 {
        let vp = vp_idx.map_or(Complex64::ZERO, |i| x[i]);
        let vn = vn_idx.map_or(Complex64::ZERO, |i| x[i]);
        vp - vn
    };

    let scale21 = (p1.z0_ohm / p2.z0_ohm).sqrt();
    let scale12 = (p2.z0_ohm / p1.z0_ohm).sqrt();
    let s11 = diff_v(&x1, p1_pos, p1_neg) - Complex64::ONE;
    let s21 = diff_v(&x1, p2_pos, p2_neg).scale(scale21);
    let s22 = diff_v(&x2, p2_pos, p2_neg) - Complex64::ONE;
    let s12 = diff_v(&x2, p1_pos, p1_neg).scale(scale12);

    Ok(SParam2Point {
        freq_hz,
        s11,
        s21,
        s12,
        s22,
    })
}

/// Extract 2-port S-parameters (`S11, S21, S12, S22`) using Norton port conductance stamping
/// with 1 complex LU factorization + 2 RHS solves per frequency point (zero matrix inversion).
pub fn solve_sparam2(
    elements: &[Element],
    port1: PortSpec,
    port2: PortSpec,
    freqs_hz: &[f64],
    cfg: &LinearSolverConfig,
) -> Result<SParam2Result, MnaError> {
    validate_rf_freqs(freqs_hz)?;
    let ext_nodes = collect_external_nodes(elements);
    validate_port_spec(&ext_nodes, port1, "SPARAM2 port1", true)?;
    validate_port_spec(&ext_nodes, port2, "SPARAM2 port2", true)?;

    let mut aug = Vec::with_capacity(elements.len() + 2);
    for e in elements {
        // Zero out any external AC excitation while preserving topology/impedances.
        match e {
            Element::VoltageSource {
                id,
                n_pos,
                n_neg,
                dc,
                tran,
                ..
            } => aug.push(Element::VoltageSource {
                id: id.clone(),
                n_pos: *n_pos,
                n_neg: *n_neg,
                dc: *dc,
                ac: Complex64::ZERO,
                tran: tran.clone(),
            }),
            Element::CurrentSource {
                id,
                n_pos,
                n_neg,
                dc,
                tran,
                ..
            } => aug.push(Element::CurrentSource {
                id: id.clone(),
                n_pos: *n_pos,
                n_neg: *n_neg,
                dc: *dc,
                ac: Complex64::ZERO,
                tran: tran.clone(),
            }),
            _ => aug.push(e.clone()),
        }
    }
    let p1_id = alloc_unique_elem_id(&aug, "__port1_z0");
    aug.push(Element::Resistor {
        id: p1_id,
        n_pos: port1.n_pos,
        n_neg: port1.n_neg,
        resistance_ohm: port1.z0_ohm,
    });
    let p2_id = alloc_unique_elem_id(&aug, "__port2_z0");
    aug.push(Element::Resistor {
        id: p2_id,
        n_pos: port2.n_pos,
        n_neg: port2.n_neg,
        resistance_ohm: port2.z0_ohm,
    });

    let mna = compile_circuit(&aug, AnalysisKind::Ac, GminPolicy::StrictError)?;
    let p1_pos = mna.node_var_checked(port1.n_pos)?;
    let p1_neg = mna.node_var_checked(port1.n_neg)?;
    let p2_pos = mna.node_var_checked(port2.n_pos)?;
    let p2_neg = mna.node_var_checked(port2.n_neg)?;

    let mut points = Vec::with_capacity(freqs_hz.len());
    for &f in freqs_hz {
        points.push(eval_sparam_at_freq(
            &mna, port1, port2, p1_pos, p1_neg, p2_pos, p2_neg, f, cfg,
        )?);
    }

    let s21_db: Vec<f64> = points.iter().map(|p| p.s21.db20()).collect();
    let mut peak_idx = 0usize;
    let mut peak_s21_db = f64::NEG_INFINITY;
    for (i, &db) in s21_db.iter().enumerate() {
        if db > peak_s21_db {
            peak_s21_db = db;
            peak_idx = i;
        }
    }
    let il_min_db = -peak_s21_db;
    let thr = peak_s21_db - 3.0;

    // Log-frequency interpolation for genuine -3 dB lower/upper crossings relative to peak.
    // Never fabricate sweep endpoints when a side does not actually cross -3 dB.
    let mut has_f_lo = false;
    let mut f_lo_hz = f64::NAN;
    for i in (0..peak_idx).rev() {
        if s21_db[i] <= thr && s21_db[i + 1] > thr {
            let denom = s21_db[i + 1] - s21_db[i];
            let frac = if denom > 1e-18 {
                ((thr - s21_db[i]) / denom).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let lf = points[i].freq_hz.ln()
                + frac * (points[i + 1].freq_hz.ln() - points[i].freq_hz.ln());
            f_lo_hz = lf.exp();
            has_f_lo = f_lo_hz.is_finite() && f_lo_hz > 0.0;
            break;
        }
    }
    let mut has_f_hi = false;
    let mut f_hi_hz = f64::NAN;
    for i in (peak_idx + 1)..points.len() {
        if s21_db[i - 1] > thr && s21_db[i] <= thr {
            let denom = s21_db[i] - s21_db[i - 1];
            let frac = if denom < -1e-18 {
                ((thr - s21_db[i - 1]) / denom).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let lf = points[i - 1].freq_hz.ln()
                + frac * (points[i].freq_hz.ln() - points[i - 1].freq_hz.ln());
            f_hi_hz = lf.exp();
            has_f_hi = f_hi_hz.is_finite() && f_hi_hz > 0.0;
            break;
        }
    }

    let both_edges = has_f_lo && has_f_hi && f_hi_hz > f_lo_hz;
    let f0_hz = if both_edges {
        // Overflow-safe geometric mean via log-space average (handles 1e160..1e165 Hz).
        (0.5 * (f_lo_hz.ln() + f_hi_hz.ln())).exp()
    } else {
        f64::NAN
    };
    let bw_3db_hz = if both_edges {
        (f_hi_hz - f_lo_hz).max(0.0)
    } else {
        f64::NAN
    };

    // Evaluate exact S-parameters at f0_hz for grid-independent IL@f0 and S11@f0 when both edges exist.
    let (il_f0_db, s11_f0_db, extra_fac, extra_sol) =
        if both_edges && f0_hz.is_finite() && f0_hz > 0.0 && (2.0 * std::f64::consts::PI * f0_hz).is_finite() {
            let p0 = eval_sparam_at_freq(
                &mna, port1, port2, p1_pos, p1_neg, p2_pos, p2_neg, f0_hz, cfg,
            )?;
            (-p0.s21.db20(), p0.s11.db20(), 1usize, 2usize)
        } else {
            (f64::NAN, f64::NAN, 0usize, 0usize)
        };

    // Core [15%, 85%] log-bandwidth passband ripple requires >= 2 core samples; otherwise NaN.
    let mut core_min_il = f64::INFINITY;
    let mut core_max_il = f64::NEG_INFINITY;
    let mut core_count = 0usize;
    if both_edges {
        let ln_lo = f_lo_hz.ln();
        let ln_hi = f_hi_hz.ln();
        let core_lo = (ln_lo + 0.15 * (ln_hi - ln_lo)).exp();
        let core_hi = (ln_lo + 0.85 * (ln_hi - ln_lo)).exp();
        for (i, p) in points.iter().enumerate() {
            if p.freq_hz >= core_lo && p.freq_hz <= core_hi {
                let il = -s21_db[i];
                if il < core_min_il {
                    core_min_il = il;
                }
                if il > core_max_il {
                    core_max_il = il;
                }
                core_count += 1;
            }
        }
    }
    let ripple_db = if core_count >= 2 && core_max_il >= core_min_il {
        core_max_il - core_min_il
    } else {
        f64::NAN
    };

    Ok(SParam2Result {
        factor_count: freqs_hz.len() + extra_fac,
        solve_count: 2 * freqs_hz.len() + extra_sol,
        points,
        has_f_lo,
        has_f_hi,
        f_lo_hz,
        f_hi_hz,
        f0_hz,
        bw_3db_hz,
        il_min_db,
        il_f0_db,
        s11_f0_db,
        ripple_db,
        warnings: mna.warnings,
        evidence: ScopeEvidence::default_linear(mna.missing_evidence),
    })
}

#[derive(Debug, Clone)]
pub struct PdnZ11Point {
    pub freq_hz: f64,
    pub z11: Complex64,
}

#[derive(Debug, Clone)]
pub struct PdnZ11Result {
    pub points: Vec<PdnZ11Point>,
    pub z_max_ohm: f64,
    pub f_zmax_hz: f64,
    /// Detected local impedance minima `(freq_hz, |Z11|_ohm)` (self-resonant frequencies).
    pub srf_valleys: Vec<(f64, f64)>,
    /// Detected local impedance maxima `(freq_hz, |Z11|_ohm)` (parallel anti-resonance peaks).
    pub anti_peaks: Vec<(f64, f64)>,
    pub warnings: Vec<TopologyWarning>,
    pub evidence: ScopeEvidence,
}

/// Extract broadband PDN driving-point impedance `Z11(jw)` (no terminating resistor;
/// unit 1 A AC current injection across `port`, 1 LU + 1 RHS per frequency).
pub fn solve_pdn_z11(
    elements: &[Element],
    port: PortSpec,
    freqs_hz: &[f64],
    cfg: &LinearSolverConfig,
) -> Result<PdnZ11Result, MnaError> {
    validate_rf_freqs(freqs_hz)?;
    let ext_nodes = collect_external_nodes(elements);
    validate_port_spec(&ext_nodes, port, "PDN port", false)?;

    let mna = compile_circuit(elements, AnalysisKind::Ac, GminPolicy::StrictError)?;
    let pos_var = mna.node_var_checked(port.n_pos)?;
    let neg_var = mna.node_var_checked(port.n_neg)?;

    let mut rhs = vec![Complex64::ZERO; mna.dim];
    if let Some(i) = pos_var {
        rhs[i] += Complex64::ONE;
    }
    if let Some(i) = neg_var {
        rhs[i] -= Complex64::ONE;
    }

    let eval_z11 = |freq_hz: f64| -> Result<Complex64, MnaError> {
        let mat = mna.build_ac_matrix(freq_hz)?;
        let factor = LinearFactor::factor_csc(&mat, cfg)?;
        let (x, _) = factor.solve(&rhs, cfg)?;
        let vp = pos_var.map_or(Complex64::ZERO, |idx| x[idx]);
        let vn = neg_var.map_or(Complex64::ZERO, |idx| x[idx]);
        Ok(vp - vn)
    };

    let mut points = Vec::with_capacity(freqs_hz.len());
    let mut z_max_ohm = 0.0f64;
    let mut f_zmax_hz = freqs_hz[0];

    for &f in freqs_hz {
        let z11 = eval_z11(f)?;
        let mag = z11.abs();
        if !mag.is_finite() {
            return Err(MnaError::NearSingular {
                pivot_idx: 0,
                min_pivot: 0.0,
                max_pivot: f64::INFINITY,
                growth: f64::INFINITY,
            });
        }
        if mag > z_max_ohm {
            z_max_ohm = mag;
            f_zmax_hz = f;
        }
        points.push(PdnZ11Point { freq_hz: f, z11 });
    }

    let mags: Vec<f64> = points.iter().map(|p| p.z11.abs()).collect();
    // Exact non-uniform 3-point Lagrange quadratic fit in log(f)-log(|Z|) with curvature,
    // strict bracket `(x0, x2)` check, and strict re-evaluation improvement gate.
    let refine_extremum = |i: usize, is_min: bool| -> Result<(f64, f64), MnaError> {
        let best_grid = (points[i].freq_hz, mags[i]);
        let x0 = points[i - 1].freq_hz.ln();
        let x1 = points[i].freq_hz.ln();
        let x2 = points[i + 1].freq_hz.ln();
        let h0 = x1 - x0;
        let h1 = x2 - x1;
        let h_tot = x2 - x0;
        if !(h0 > 0.0 && h1 > 0.0 && h_tot > 0.0) {
            return Ok(best_grid);
        }
        let y0 = mags[i - 1].max(1e-300).ln();
        let y1 = mags[i].max(1e-300).ln();
        let y2 = mags[i + 1].max(1e-300).ln();
        let s0 = (y1 - y0) / h0;
        let s1 = (y2 - y1) / h1;
        let a = (s1 - s0) / h_tot;
        let b = (s0 * h1 + s1 * h0) / h_tot;
        let curvature_ok = if is_min { a > 1e-18 } else { a < -1e-18 };
        if !curvature_ok || !a.is_finite() || !b.is_finite() {
            return Ok(best_grid);
        }
        let x_star = x1 - b / (2.0 * a);
        if !(x_star.is_finite() && x_star > x0 && x_star < x2) {
            return Ok(best_grid);
        }
        let f_cand = x_star.exp();
        if !(f_cand.is_finite() && f_cand > points[i - 1].freq_hz && f_cand < points[i + 1].freq_hz) {
            return Ok(best_grid);
        }
        let z_cand = eval_z11(f_cand)?.abs();
        let improved = if is_min {
            z_cand.is_finite() && z_cand < best_grid.1
        } else {
            z_cand.is_finite() && z_cand > best_grid.1
        };
        if improved {
            Ok((f_cand, z_cand))
        } else {
            Ok(best_grid)
        }
    };

    let mut srf_valleys = Vec::new();
    let mut anti_peaks = Vec::new();
    for i in 1..mags.len().saturating_sub(1) {
        if mags[i] < mags[i - 1] && mags[i] <= mags[i + 1] {
            let (f_ref, z_ref) = refine_extremum(i, true)?;
            srf_valleys.push((f_ref, z_ref));
        } else if mags[i] > mags[i - 1] && mags[i] >= mags[i + 1] {
            let (f_ref, z_ref) = refine_extremum(i, false)?;
            if z_ref > z_max_ohm {
                z_max_ohm = z_ref;
                f_zmax_hz = f_ref;
            }
            anti_peaks.push((f_ref, z_ref));
        }
    }

    Ok(PdnZ11Result {
        points,
        z_max_ohm,
        f_zmax_hz,
        srf_valleys,
        anti_peaks,
        warnings: mna.warnings,
        evidence: ScopeEvidence::default_linear(mna.missing_evidence),
    })
}

/// Checked Tian (2001) IEEE C&D Eqs. (30)-(32) verifying relative denominator scale and finiteness.
pub fn compute_tian_from_abcd_checked(
    a: Complex64,
    b: Complex64,
    c: Complex64,
    d: Complex64,
) -> Result<(Complex64, Complex64, Complex64), String> {
    if !(a.is_finite() && b.is_finite() && c.is_finite() && d.is_finite()) {
        return Err("non-finite Tian ABCD injection response".to_string());
    }
    let det = a * d - b * c;
    let two_det = det.scale(2.0);
    let denom = Complex64::ONE - two_det + a - d;
    let term_scale = 1.0_f64
        .max(two_det.abs())
        .max(a.abs())
        .max(d.abs())
        .max(2.0 * (a.abs() * d.abs()).max(b.abs() * c.abs()));
    if !denom.is_finite() || !term_scale.is_finite() || denom.abs() <= 1e-12 * term_scale {
        return Err(format!(
            "Tian Eq.30 denominator is singular/near-zero (|denom|={:.3e}, scale={term_scale:.3e})",
            denom.abs()
        ));
    }
    let t_true = (two_det - a + d) / denom;
    let t_normal = (det - a) / denom;
    let t_reverse = (det + d) / denom;
    if !(t_true.is_finite() && t_normal.is_finite() && t_reverse.is_finite()) {
        return Err("Tian return-ratio computation yielded non-finite complex value".to_string());
    }
    Ok((t_true, t_normal, t_reverse))
}

/// Tian (2001) IEEE C&D Eqs. (30)-(32): compute `(T_true, T_normal, T_reverse)` from
/// the 2-port injection matrix `[i_f; v_e] = [[A, B], [C, D]] [i_inj; v_inj]`.
///
/// Caller MUST enforce `i_f = -I_Vinj^{MNA}` (i.e. `A = -I_Vinj^{(i)}`, `B = -I_Vinj^{(v)}`).
#[inline]
pub fn compute_tian_from_abcd(
    a: Complex64,
    b: Complex64,
    c: Complex64,
    d: Complex64,
) -> (Complex64, Complex64, Complex64) {
    match compute_tian_from_abcd_checked(a, b, c, d) {
        Ok(v) => v,
        Err(_) => (
            Complex64::new(f64::NAN, f64::NAN),
            Complex64::new(f64::NAN, f64::NAN),
            Complex64::new(f64::NAN, f64::NAN),
        ),
    }
}

#[derive(Debug, Clone)]
pub struct TianAcPoint {
    pub freq_hz: f64,
    pub t_true: Complex64,
    pub t_normal: Complex64,
    pub t_reverse: Complex64,
}

#[derive(Debug, Clone)]
pub struct TianAcResult {
    pub points: Vec<TianAcPoint>,
    pub f_0db_hz: f64,
    pub pm_deg: f64,
    pub f_180_hz: f64,
    pub gm_db: f64,
    pub pm_mid_deg: f64,
    pub max_rev_db: f64,
    pub factor_count: usize,
    pub solve_count: usize,
    pub warnings: Vec<TopologyWarning>,
    pub evidence: ScopeEvidence,
}

fn dedup_crossings(cands: Vec<(f64, f64)>) -> Vec<(f64, f64)> {
    let mut out: Vec<(f64, f64)> = Vec::with_capacity(cands.len());
    for (f, val) in cands {
        if let Some(&(prev_f, _)) = out.last() {
            if (f - prev_f).abs() <= 1e-9 * f.abs().max(prev_f.abs()).max(1e-30) {
                continue;
            }
        }
        out.push((f, val));
    }
    out
}

fn extract_pm_gm(freqs: &[f64], t_vals: &[Complex64]) -> (f64, f64, f64, f64) {
    let n = freqs.len();
    if n == 0 {
        return (0.0, f64::NAN, 0.0, f64::INFINITY);
    }
    let db: Vec<f64> = t_vals.iter().map(|z| z.db20()).collect();
    let mut ph = Vec::with_capacity(n);
    let mut prev_raw = t_vals[0].arg_deg();
    ph.push(prev_raw);
    for z in t_vals.iter().skip(1) {
        let raw = z.arg_deg();
        let mut delta = raw - prev_raw;
        while delta > 180.0 {
            delta -= 360.0;
        }
        while delta <= -180.0 {
            delta += 360.0;
        }
        let next_ph = ph[ph.len() - 1] + delta;
        ph.push(next_ph);
        prev_raw = raw;
    }

    const DB_HIT_TOL: f64 = 1e-9;
    const PH_HIT_TOL: f64 = 1e-9;

    // 1. Gain crossover (0 dB): check exact grid/endpoint hits and strict downward crossings.
    let mut gain_hits: Vec<(f64, f64)> = Vec::new();
    for i in 0..n {
        if db[i].is_finite() && db[i].abs() <= DB_HIT_TOL {
            let downward_or_isolated = n == 1
                || (i > 0 && db[i - 1] > DB_HIT_TOL)
                || (i + 1 < n && db[i + 1] < -DB_HIT_TOL);
            if downward_or_isolated {
                gain_hits.push((freqs[i], 180.0 + ph[i]));
            }
        }
        if i > 0 && db[i - 1] > DB_HIT_TOL && db[i] < -DB_HIT_TOL {
            let frac = (0.0 - db[i - 1]) / (db[i] - db[i - 1]);
            let f_cross =
                (freqs[i - 1].ln() + frac * (freqs[i].ln() - freqs[i - 1].ln())).exp();
            let ph_cross = ph[i - 1] + frac * (ph[i] - ph[i - 1]);
            gain_hits.push((f_cross, 180.0 + ph_cross));
        }
    }
    let gain_hits = dedup_crossings(gain_hits);
    let (f_0db_hz, pm_deg) = gain_hits.first().copied().unwrap_or((0.0, f64::NAN));

    // 2. Phase crossover (-180 deg): check exact grid/endpoint hits and strict downward crossings.
    let mut phase_hits: Vec<(f64, f64)> = Vec::new();
    for i in 0..n {
        if ph[i].is_finite() && (ph[i] + 180.0).abs() <= PH_HIT_TOL {
            let downward_or_isolated = n == 1
                || (i > 0 && ph[i - 1] > -180.0 + PH_HIT_TOL)
                || (i + 1 < n && ph[i + 1] < -180.0 - PH_HIT_TOL);
            if downward_or_isolated {
                phase_hits.push((freqs[i], -db[i]));
            }
        }
        if i > 0 && ph[i - 1] > -180.0 + PH_HIT_TOL && ph[i] < -180.0 - PH_HIT_TOL {
            let frac = (-180.0 - ph[i - 1]) / (ph[i] - ph[i - 1]);
            let f_cross =
                (freqs[i - 1].ln() + frac * (freqs[i].ln() - freqs[i - 1].ln())).exp();
            let db_cross = db[i - 1] + frac * (db[i] - db[i - 1]);
            phase_hits.push((f_cross, -db_cross));
        }
    }
    let phase_hits = dedup_crossings(phase_hits);
    let (f_180_hz, gm_db) = phase_hits.first().copied().unwrap_or((0.0, f64::INFINITY));

    (f_0db_hz, pm_deg, f_180_hz, gm_db)
}

/// Extract Tian (2001) bidirectional loop return ratio `T_true`, Middlebrook `T_normal`,
/// and reverse return ratio `T_reverse` across `freqs_hz` using 1 LU + 2 RHS per frequency.
///
/// Automatically inserts probe voltage source `V__tian_probe` with `+` at `node_e` and `-` at `node_f`,
/// zeros external AC sources, and strictly applies `i_f = -I_{V_inj}^{MNA}`.
pub fn solve_tian_ac(
    elements: &[Element],
    node_e: NodeId,
    node_f: NodeId,
    freqs_hz: &[f64],
    cfg: &LinearSolverConfig,
) -> Result<TianAcResult, MnaError> {
    validate_rf_freqs(freqs_hz)?;
    if node_e == node_f {
        return Err(MnaError::InvalidConfig(
            "TIAN_PROBE node_e and node_f must be distinct".to_string(),
        ));
    }
    let ext_nodes = collect_external_nodes(elements);
    if node_e != NodeId::GND && !ext_nodes.contains(&node_e) {
        return Err(MnaError::InvalidConfig(format!(
            "TIAN_PROBE node_e NodeId({}) does not exist in original circuit",
            node_e.0
        )));
    }
    if node_f != NodeId::GND && !ext_nodes.contains(&node_f) {
        return Err(MnaError::InvalidConfig(format!(
            "TIAN_PROBE node_f NodeId({}) does not exist in original circuit",
            node_f.0
        )));
    }

    let mut aug = Vec::with_capacity(elements.len() + 1);
    for e in elements {
        match e {
            Element::VoltageSource {
                id,
                n_pos,
                n_neg,
                dc,
                tran,
                ..
            } => aug.push(Element::VoltageSource {
                id: id.clone(),
                n_pos: *n_pos,
                n_neg: *n_neg,
                dc: *dc,
                ac: Complex64::ZERO,
                tran: tran.clone(),
            }),
            Element::CurrentSource {
                id,
                n_pos,
                n_neg,
                dc,
                tran,
                ..
            } => aug.push(Element::CurrentSource {
                id: id.clone(),
                n_pos: *n_pos,
                n_neg: *n_neg,
                dc: *dc,
                ac: Complex64::ZERO,
                tran: tran.clone(),
            }),
            _ => aug.push(e.clone()),
        }
    }
    let probe_id = alloc_unique_elem_id(&aug, "__tian_v_inj");
    aug.push(Element::VoltageSource {
        id: probe_id.clone(),
        n_pos: node_e,
        n_neg: node_f,
        dc: 0.0,
        ac: Complex64::ZERO,
        tran: Waveform::Dc(0.0),
    });

    let mna = compile_circuit(&aug, AnalysisKind::Ac, GminPolicy::StrictError)?;
    let b_inj = mna
        .branch_var(&probe_id)
        .ok_or_else(|| MnaError::InvalidConfig("missing Tian probe branch".to_string()))?;
    let e_var = mna.node_var_checked(node_e)?;
    let _f_var = mna.node_var_checked(node_f)?;

    // Solve 1 RHS: voltage injection v_inj = 1, i_inj = 0
    let mut rhs_v = vec![Complex64::ZERO; mna.dim];
    rhs_v[b_inj] = Complex64::ONE;

    // Solve 2 RHS: current injection i_inj = 1 entering node_e, v_inj = 0
    let mut rhs_i = vec![Complex64::ZERO; mna.dim];
    if let Some(ev) = e_var {
        rhs_i[ev] = Complex64::ONE;
    }

    let mut points = Vec::with_capacity(freqs_hz.len());
    let mut t_true_vec = Vec::with_capacity(freqs_hz.len());
    let mut t_norm_vec = Vec::with_capacity(freqs_hz.len());
    let mut max_rev_db = f64::NEG_INFINITY;

    for &f in freqs_hz {
        let mat = mna.build_ac_matrix(f)?;
        let factor = LinearFactor::factor_csc(&mat, cfg)?;

        let (xv, _) = factor.solve(&rhs_v, cfg)?;
        let (xi, _) = factor.solve(&rhs_i, cfg)?;

        // Critical MNA branch-current sign inversion: i_f = -I_{V_inj}^{MNA}
        let b_val = -xv[b_inj];
        let d_val = e_var.map_or(Complex64::ZERO, |i| xv[i]);
        let a_val = -xi[b_inj];
        let c_val = e_var.map_or(Complex64::ZERO, |i| xi[i]);

        let (t_true, t_normal, t_reverse) =
            compute_tian_from_abcd_checked(a_val, b_val, c_val, d_val).map_err(|reason| {
                MnaError::InvalidConfig(format!(
                    "Tian loop gain undefined at freq={f:.6e} Hz: {reason}"
                ))
            })?;
        let rev_db = t_reverse.db20();
        if !rev_db.is_finite() {
            return Err(MnaError::InvalidConfig(format!(
                "Tian reverse return ratio non-finite at freq={f:.6e} Hz"
            )));
        }
        if rev_db > max_rev_db {
            max_rev_db = rev_db;
        }
        t_true_vec.push(t_true);
        t_norm_vec.push(t_normal);
        points.push(TianAcPoint {
            freq_hz: f,
            t_true,
            t_normal,
            t_reverse,
        });
    }

    let (f_0db_hz, pm_deg, f_180_hz, gm_db) = extract_pm_gm(freqs_hz, &t_true_vec);
    let (_, pm_mid_deg, _, _) = extract_pm_gm(freqs_hz, &t_norm_vec);

    Ok(TianAcResult {
        factor_count: freqs_hz.len(),
        solve_count: 2 * freqs_hz.len(),
        points,
        f_0db_hz,
        pm_deg,
        f_180_hz,
        gm_db,
        pm_mid_deg,
        max_rev_db,
        warnings: mna.warnings,
        evidence: ScopeEvidence::default_linear(mna.missing_evidence),
    })
}

/// Provenance and validity of the steady-state settling target used by `TransientProbeStat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetSource {
    ExternalOverride,
    DcOperatingPoint,
    Unavailable,
}

#[derive(Debug, Clone)]
pub struct TransientProbeStat {
    pub label: String,
    pub node: NodeId,
    pub v_init: f64,
    /// Actual waveform voltage at the final transient timestamp `t_stop` (always recorded).
    pub v_end: f64,
    /// Credible steady-state target voltage (`NaN` when `target_valid == false`).
    pub v_final: f64,
    pub target_valid: bool,
    pub target_source: TargetSource,
    pub target_reason: Option<String>,
    /// Overshoot percentage relative to `v_final` (`NaN` when `target_valid == false`).
    pub overshoot_pct: f64,
    pub t_settle_12b_s: Option<f64>,
    pub t_settle_16b_s: Option<f64>,
}

fn find_settling_time_values(ts: &[f64], vs: &[f64], v_target: f64, tol: f64) -> Option<f64> {
    if ts.is_empty() || ts.len() != vs.len() || !v_target.is_finite() || !tol.is_finite() {
        return None;
    }
    let last_v = vs[vs.len() - 1];
    if !last_v.is_finite() {
        return None;
    }
    let last_err = (last_v - v_target).abs();
    if last_err > tol {
        return None;
    }
    for i in (0..vs.len()).rev() {
        let err_i = (vs[i] - v_target).abs();
        if !err_i.is_finite() || err_i > tol {
            if i + 1 >= vs.len() {
                return None;
            }
            let t0 = ts[i];
            let t1 = ts[i + 1];
            let err_next = (vs[i + 1] - v_target).abs();
            let denom = (err_i - err_next).max(1e-30);
            let frac = ((err_i - tol) / denom).clamp(0.0, 1.0);
            return Some(t0 + frac * (t1 - t0));
        }
    }
    Some(ts[0])
}

fn compute_stats_from_series(
    label: String,
    node: NodeId,
    ts: &[f64],
    vs: &[f64],
    target_override: Option<f64>,
    target_source: TargetSource,
    target_reason: Option<String>,
) -> TransientProbeStat {
    if ts.is_empty() || vs.is_empty() {
        return TransientProbeStat {
            label,
            node,
            v_init: f64::NAN,
            v_end: f64::NAN,
            v_final: f64::NAN,
            target_valid: false,
            target_source: TargetSource::Unavailable,
            target_reason: target_reason.or_else(|| Some("empty transient sample list".to_string())),
            overshoot_pct: f64::NAN,
            t_settle_12b_s: None,
            t_settle_16b_s: None,
        };
    }
    let v_init = vs[0];
    let v_end = vs[vs.len() - 1];

    let Some(v_final) = target_override.filter(|v| v.is_finite()) else {
        return TransientProbeStat {
            label,
            node,
            v_init,
            v_end,
            v_final: f64::NAN,
            target_valid: false,
            target_source: TargetSource::Unavailable,
            target_reason: target_reason
                .or_else(|| Some("steady-state target unavailable (no valid DC or external target)".to_string())),
            overshoot_pct: f64::NAN,
            t_settle_12b_s: None,
            t_settle_16b_s: None,
        };
    };

    let mut v_min = f64::INFINITY;
    let mut v_max = f64::NEG_INFINITY;
    for &v in vs {
        if v < v_min {
            v_min = v;
        }
        if v > v_max {
            v_max = v;
        }
    }
    let dv = v_final - v_init;
    let overshoot_pct = if dv.abs() > 1e-15 {
        if dv > 0.0 {
            ((v_max - v_final) / dv * 100.0).max(0.0)
        } else {
            ((v_final - v_min) / dv.abs() * 100.0).max(0.0)
        }
    } else {
        0.0
    };

    let full_scale = v_final.abs().max(dv.abs()).max(1e-12);
    let tol_12b = full_scale / 8192.0; // 0.5 LSB at 12-bit = FS / 2^13
    let tol_16b = full_scale / 131072.0; // 0.5 LSB at 16-bit = FS / 2^17
    let t_settle_12b_s = find_settling_time_values(ts, vs, v_final, tol_12b);
    let t_settle_16b_s = find_settling_time_values(ts, vs, v_final, tol_16b);

    TransientProbeStat {
        label,
        node,
        v_init,
        v_end,
        v_final,
        target_valid: true,
        target_source,
        target_reason,
        overshoot_pct,
        t_settle_12b_s,
        t_settle_16b_s,
    }
}

/// Checked transient probe statistics validating `node` against `CompiledMna` external nodes
/// and explicitly tracking steady-state target provenance/validity (never faking `v_end` as steady state).
pub fn compute_transient_probe_stats_checked(
    mna: &CompiledMna,
    label: impl Into<String>,
    samples: &[TransientSample],
    node: NodeId,
    target_override: Option<f64>,
    target_source: TargetSource,
    target_reason: Option<String>,
) -> Result<TransientProbeStat, MnaError> {
    let _ = mna.node_var_checked(node)?;
    let mut ts = Vec::with_capacity(samples.len());
    let mut vs = Vec::with_capacity(samples.len());
    for s in samples {
        ts.push(s.t);
        vs.push(s.try_node_voltage(mna, node)?);
    }
    Ok(compute_stats_from_series(
        label.into(),
        node,
        &ts,
        &vs,
        target_override,
        target_source,
        target_reason,
    ))
}

/// Compute step final value, overshoot %, and 12-bit / 16-bit 0.5-LSB settling times
/// for a probed transient waveform (`SLYT701` / `SLAA571A`).
/// When `target_override` is `None`, marks settling/overshoot as undeterminable (`NaN` / `None`)
/// while preserving `v_end` (never treats the final sample as a fake steady-state target).
pub fn compute_transient_probe_stats(
    label: impl Into<String>,
    samples: &[TransientSample],
    node: NodeId,
    target_override: Option<f64>,
) -> TransientProbeStat {
    let ts: Vec<f64> = samples.iter().map(|s| s.t).collect();
    let vs: Vec<f64> = samples
        .iter()
        .map(|s| s.node_voltage_checked(node).unwrap_or(f64::NAN))
        .collect();
    let src = if target_override.is_some() {
        TargetSource::ExternalOverride
    } else {
        TargetSource::Unavailable
    };
    compute_stats_from_series(label.into(), node, &ts, &vs, target_override, src, None)
}
