//! Continuous MNA matrix assembly (`C * x' + G * x = s(t)`), DC operating point,
//! AC frequency sweep, and L-stable TR-BDF2 / Trapezoidal / BE transient engine.

use std::collections::{BTreeMap, BTreeSet};

use crate::mna_spice::solver::{CscMatrix, LinearFactor, SolveDiagnostics, SolverBackend};
use crate::mna_spice::topology::{check_topology, expand_elements, TopologyCheckMode};
use crate::mna_spice::{
    AnalysisKind, Breakpoint, Complex64, Element, GminPolicy, LinearSolverConfig, MnaError,
    NodeId, ScopeEvidence, TopologyWarning, TransientConfig, TransientMethod, Waveform,
};

/// Default transient trajectory memory budget (128 MiB) to prevent OOM on large circuits/strides.
pub const DEFAULT_MAX_TRANSIENT_MEMORY_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone)]
pub(crate) enum SourceStamp {
    Voltage {
        branch_idx: usize,
        dc: f64,
        ac: Complex64,
        tran: Waveform,
    },
    Current {
        n_pos: Option<usize>,
        n_neg: Option<usize>,
        dc: f64,
        ac: Complex64,
        tran: Waveform,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct CapIc {
    pub id: String,
    pub n_pos: Option<usize>,
    pub n_neg: Option<usize>,
    pub v_init: Option<f64>,
}

#[derive(Debug, Clone)]
pub(crate) struct IndIc {
    pub id: String,
    pub n_pos: Option<usize>,
    pub n_neg: Option<usize>,
    pub branch_idx: usize,
    pub i_init: Option<f64>,
}

/// Compiled linear MNA template (`C * x' + G * x = s(t)`), built after parasitic expansion
/// and pure-`std` topology/Index-2 precheck.
#[derive(Debug, Clone)]
pub struct CompiledMna {
    pub num_nodes: usize,
    pub user_nodes: usize,
    /// Exact set of external non-ground node IDs present in the original unexpanded circuit.
    pub external_nodes: BTreeSet<NodeId>,
    pub num_branches: usize,
    pub dim: usize,
    pub warnings: Vec<TopologyWarning>,
    pub gmin_shunt_nodes: Vec<NodeId>,
    pub dynamic_mask: Vec<bool>,
    pub branch_map: BTreeMap<String, usize>,
    pub missing_evidence: Vec<String>,
    pub(crate) g_triplets: Vec<(usize, usize, f64)>,
    pub(crate) c_triplets: Vec<(usize, usize, f64)>,
    /// Frequency-dependent AC inductor loss coefficients `(branch_idx, L / Q)`.
    pub(crate) ind_q_loss: Vec<(usize, f64)>,
    pub(crate) sources: Vec<SourceStamp>,
    pub(crate) caps: Vec<CapIc>,
    pub(crate) inds: Vec<IndIc>,
    pub(crate) expanded_elements: Vec<Element>,
}

impl CompiledMna {
    #[inline]
    pub fn node_var(&self, node: NodeId) -> Option<usize> {
        if node.0 == 0 || node.0 > self.num_nodes {
            None
        } else {
            Some(node.0 - 1)
        }
    }

    /// Fallible external-node accessor: distinguishes `NodeId::GND` (`Ok(None)`),
    /// valid original external node variables (`Ok(Some(var_idx))`), and unknown or
    /// internal parasitic node IDs (`Err(InvalidConfig)`).
    #[inline]
    pub fn node_var_checked(&self, node: NodeId) -> Result<Option<usize>, MnaError> {
        if node == NodeId::GND {
            return Ok(None);
        }
        if self.external_nodes.contains(&node) && node.0 <= self.user_nodes {
            Ok(Some(node.0 - 1))
        } else {
            Err(MnaError::InvalidConfig(format!(
                "unknown or internal node NodeId({}) (valid external nodes: {:?})",
                node.0, self.external_nodes
            )))
        }
    }

    #[inline]
    pub fn branch_var(&self, elem_id: &str) -> Option<usize> {
        self.branch_map.get(elem_id).copied()
    }

    pub fn eval_dc_rhs(&self) -> Vec<f64> {
        let mut rhs = vec![0.0f64; self.dim];
        for src in &self.sources {
            match src {
                SourceStamp::Voltage { branch_idx, dc, .. } => rhs[*branch_idx] += *dc,
                SourceStamp::Current {
                    n_pos, n_neg, dc, ..
                } => {
                    if let Some(p) = *n_pos {
                        rhs[p] -= *dc;
                    }
                    if let Some(n) = *n_neg {
                        rhs[n] += *dc;
                    }
                }
            }
        }
        rhs
    }

    pub fn eval_ac_rhs(&self) -> Vec<Complex64> {
        let mut rhs = vec![Complex64::ZERO; self.dim];
        for src in &self.sources {
            match src {
                SourceStamp::Voltage { branch_idx, ac, .. } => rhs[*branch_idx] += *ac,
                SourceStamp::Current {
                    n_pos, n_neg, ac, ..
                } => {
                    if let Some(p) = *n_pos {
                        rhs[p] -= *ac;
                    }
                    if let Some(n) = *n_neg {
                        rhs[n] += *ac;
                    }
                }
            }
        }
        rhs
    }

    pub fn eval_tran_rhs(&self, t: f64, from_left: bool) -> Vec<f64> {
        let mut rhs = vec![0.0f64; self.dim];
        for src in &self.sources {
            match src {
                SourceStamp::Voltage {
                    branch_idx, tran, ..
                } => rhs[*branch_idx] += tran.eval(t, from_left),
                SourceStamp::Current {
                    n_pos, n_neg, tran, ..
                } => {
                    let v = tran.eval(t, from_left);
                    if let Some(p) = *n_pos {
                        rhs[p] -= v;
                    }
                    if let Some(n) = *n_neg {
                        rhs[n] += v;
                    }
                }
            }
        }
        rhs
    }

    /// Assemble complex AC matrix `G + R_Q(w) + j * w * C` in CSC format.
    pub fn build_ac_matrix(&self, freq_hz: f64) -> Result<CscMatrix<Complex64>, MnaError> {
        if !(freq_hz.is_finite() && freq_hz >= 0.0) {
            return Err(MnaError::InvalidConfig(format!(
                "invalid AC frequency {freq_hz}"
            )));
        }
        let omega = 2.0 * std::f64::consts::PI * freq_hz;
        if !omega.is_finite() {
            return Err(MnaError::InvalidConfig(format!(
                "AC angular frequency overflow for freq_hz={freq_hz}"
            )));
        }
        let mut trips = Vec::with_capacity(
            self.g_triplets.len() + self.c_triplets.len() + self.ind_q_loss.len(),
        );
        for &(r, c, v) in &self.g_triplets {
            trips.push((r, c, Complex64::from_real(v)));
        }
        for &(r, c, v) in &self.c_triplets {
            trips.push((r, c, Complex64::new(0.0, omega * v)));
        }
        for &(b, l_over_q) in &self.ind_q_loss {
            trips.push((b, b, Complex64::from_real(-omega * l_over_q)));
        }
        CscMatrix::from_triplets(self.dim, &trips)
    }

    /// On-demand earliest waveform breakpoint strictly in `(t, t_stop]` across all sources.
    pub fn next_breakpoint_after(&self, t: f64, t_stop: f64) -> Option<Breakpoint> {
        let mut best: Option<Breakpoint> = None;
        for src in &self.sources {
            let wf = match src {
                SourceStamp::Voltage { tran, .. } | SourceStamp::Current { tran, .. } => tran,
            };
            if let Some(bp) = wf.next_breakpoint_after(t, t_stop) {
                match best {
                    None => best = Some(bp),
                    Some(ref mut cur) => {
                        let tol = 4.0 * f64::EPSILON * bp.time.abs().max(cur.time.abs());
                        if bp.time < cur.time - tol {
                            *cur = bp;
                        } else if (bp.time - cur.time).abs() <= tol {
                            cur.time = cur.time.min(bp.time);
                            cur.discontinuous |= bp.discontinuous;
                        }
                    }
                }
            }
        }
        best
    }

    pub fn collect_breakpoints(&self, t_stop: f64) -> Result<Vec<Breakpoint>, MnaError> {
        let mut raw = Vec::new();
        for src in &self.sources {
            match src {
                SourceStamp::Voltage { tran, .. } | SourceStamp::Current { tran, .. } => {
                    tran.collect_breakpoints(t_stop, &mut raw)?;
                }
            }
        }
        raw.sort_by(|a, b| a.time.total_cmp(&b.time));
        let mut merged: Vec<Breakpoint> = Vec::with_capacity(raw.len());
        for bp in raw {
            if let Some(last) = merged.last_mut() {
                let local_tol = 4.0 * f64::EPSILON * bp.time.abs().max(last.time.abs());
                if (bp.time - last.time).abs() <= local_tol {
                    last.discontinuous |= bp.discontinuous;
                    continue;
                }
            }
            merged.push(bp);
        }
        Ok(merged)
    }
}

/// Compile a linear circuit using default `TopologyCheckMode::BoardLinear`.
pub fn compile_circuit(
    elements: &[Element],
    analysis: AnalysisKind,
    gmin_policy: GminPolicy,
) -> Result<CompiledMna, MnaError> {
    compile_circuit_with_mode(
        elements,
        analysis,
        gmin_policy,
        TopologyCheckMode::BoardLinear,
    )
}

/// Compile a linear circuit with explicit topology checking strictness.
pub fn compile_circuit_with_mode(
    elements: &[Element],
    analysis: AnalysisKind,
    gmin_policy: GminPolicy,
    mode: TopologyCheckMode,
) -> Result<CompiledMna, MnaError> {
    let mut missing_evidence = Vec::new();
    let mut ideal_ind_missing_q = false;
    let mut ideal_cap_missing_esr = false;
    for e in elements {
        match e {
            Element::Inductor {
                dcr_ohm, q_factor, ..
            } if *dcr_ohm == 0.0 && *q_factor == 0.0 => {
                ideal_ind_missing_q = true;
            }
            Element::Capacitor {
                esr_ohm, esl_h, ..
            } if *esr_ohm == 0.0 && *esl_h == 0.0 => {
                ideal_cap_missing_esr = true;
            }
            _ => {}
        }
    }
    if ideal_ind_missing_q {
        missing_evidence.push("inductorQOrDcr".to_string());
    }
    if ideal_cap_missing_esr {
        missing_evidence.push("capacitorEsrEsl".to_string());
    }

    let expanded = expand_elements(elements)?;
    let report = check_topology(&expanded, analysis, gmin_policy, mode).into_result()?;

    let num_nodes = expanded.total_node_count;
    let mut branch_map: BTreeMap<String, usize> = BTreeMap::new();
    let mut ind_values: BTreeMap<String, f64> = BTreeMap::new();
    let mut num_branches = 0usize;

    for e in &expanded.elements {
        match e {
            Element::VoltageSource { id, .. }
            | Element::Vcvs { id, .. }
            | Element::Ccvs { id, .. }
            | Element::IdealWire { id, .. } => {
                branch_map.insert(id.clone(), num_nodes + num_branches);
                num_branches += 1;
            }
            Element::Inductor {
                id, inductance_h, ..
            } => {
                branch_map.insert(id.clone(), num_nodes + num_branches);
                ind_values.insert(id.clone(), *inductance_h);
                num_branches += 1;
            }
            _ => {}
        }
    }

    let dim = num_nodes + num_branches;
    let mut g_triplets = Vec::with_capacity(expanded.elements.len() * 4);
    let mut c_triplets = Vec::with_capacity(expanded.elements.len() * 4);
    let mut ind_q_loss = Vec::new();
    let mut sources = Vec::new();
    let mut caps = Vec::new();
    let mut inds = Vec::new();
    let mut dynamic_mask = vec![false; dim];

    let node_idx = |n: NodeId| -> Option<usize> {
        if n.0 == 0 {
            None
        } else {
            Some(n.0 - 1)
        }
    };

    for e in &expanded.elements {
        match e {
            Element::Resistor {
                n_pos,
                n_neg,
                resistance_ohm,
                ..
            } => {
                let g = 1.0 / *resistance_ohm;
                let p = node_idx(*n_pos);
                let n = node_idx(*n_neg);
                if let Some(pi) = p {
                    g_triplets.push((pi, pi, g));
                }
                if let Some(ni) = n {
                    g_triplets.push((ni, ni, g));
                }
                if let (Some(pi), Some(ni)) = (p, n) {
                    g_triplets.push((pi, ni, -g));
                    g_triplets.push((ni, pi, -g));
                }
            }
            Element::Capacitor {
                id,
                n_pos,
                n_neg,
                capacitance_f,
                v_init,
                ..
            } => {
                let p = node_idx(*n_pos);
                let n = node_idx(*n_neg);
                if let Some(pi) = p {
                    c_triplets.push((pi, pi, *capacitance_f));
                    dynamic_mask[pi] = true;
                }
                if let Some(ni) = n {
                    c_triplets.push((ni, ni, *capacitance_f));
                    dynamic_mask[ni] = true;
                }
                if let (Some(pi), Some(ni)) = (p, n) {
                    c_triplets.push((pi, ni, -*capacitance_f));
                    c_triplets.push((ni, pi, -*capacitance_f));
                }
                caps.push(CapIc {
                    id: id.clone(),
                    n_pos: p,
                    n_neg: n,
                    v_init: *v_init,
                });
            }
            Element::Inductor {
                id,
                n_pos,
                n_neg,
                inductance_h,
                q_factor,
                i_init,
                ..
            } => {
                let b = branch_map[id];
                let p = node_idx(*n_pos);
                let n = node_idx(*n_neg);
                if let Some(pi) = p {
                    g_triplets.push((pi, b, 1.0));
                    g_triplets.push((b, pi, 1.0));
                }
                if let Some(ni) = n {
                    g_triplets.push((ni, b, -1.0));
                    g_triplets.push((b, ni, -1.0));
                }
                c_triplets.push((b, b, -*inductance_h));
                dynamic_mask[b] = true;
                if *q_factor > 0.0 {
                    ind_q_loss.push((b, *inductance_h / *q_factor));
                }
                inds.push(IndIc {
                    id: id.clone(),
                    n_pos: p,
                    n_neg: n,
                    branch_idx: b,
                    i_init: *i_init,
                });
            }
            Element::MutualInductance {
                l1_id,
                l2_id,
                coupling_k,
                ..
            } => {
                let b1 = branch_map[l1_id];
                let b2 = branch_map[l2_id];
                // Separate sqrt avoids L1 * L2 underflow/overflow at extreme inductances (e.g. 1e-200 H).
                let m = *coupling_k * ind_values[l1_id].sqrt() * ind_values[l2_id].sqrt();
                c_triplets.push((b1, b2, -m));
                c_triplets.push((b2, b1, -m));
            }
            Element::VoltageSource {
                id,
                n_pos,
                n_neg,
                dc,
                ac,
                tran,
            } => {
                let b = branch_map[id];
                if let Some(pi) = node_idx(*n_pos) {
                    g_triplets.push((pi, b, 1.0));
                    g_triplets.push((b, pi, 1.0));
                }
                if let Some(ni) = node_idx(*n_neg) {
                    g_triplets.push((ni, b, -1.0));
                    g_triplets.push((b, ni, -1.0));
                }
                sources.push(SourceStamp::Voltage {
                    branch_idx: b,
                    dc: *dc,
                    ac: *ac,
                    tran: tran.clone(),
                });
            }
            Element::CurrentSource {
                n_pos,
                n_neg,
                dc,
                ac,
                tran,
                ..
            } => {
                sources.push(SourceStamp::Current {
                    n_pos: node_idx(*n_pos),
                    n_neg: node_idx(*n_neg),
                    dc: *dc,
                    ac: *ac,
                    tran: tran.clone(),
                });
            }
            Element::Vccs {
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                gm_s,
                ..
            } => {
                let op = node_idx(*n_pos);
                let on = node_idx(*n_neg);
                let cp = node_idx(*ctrl_pos);
                let cn = node_idx(*ctrl_neg);
                if let (Some(r), Some(c)) = (op, cp) {
                    g_triplets.push((r, c, *gm_s));
                }
                if let (Some(r), Some(c)) = (op, cn) {
                    g_triplets.push((r, c, -*gm_s));
                }
                if let (Some(r), Some(c)) = (on, cp) {
                    g_triplets.push((r, c, -*gm_s));
                }
                if let (Some(r), Some(c)) = (on, cn) {
                    g_triplets.push((r, c, *gm_s));
                }
            }
            Element::Vcvs {
                id,
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                gain,
            } => {
                let b = branch_map[id];
                if let Some(pi) = node_idx(*n_pos) {
                    g_triplets.push((pi, b, 1.0));
                    g_triplets.push((b, pi, 1.0));
                }
                if let Some(ni) = node_idx(*n_neg) {
                    g_triplets.push((ni, b, -1.0));
                    g_triplets.push((b, ni, -1.0));
                }
                if let Some(cp) = node_idx(*ctrl_pos) {
                    g_triplets.push((b, cp, -*gain));
                }
                if let Some(cn) = node_idx(*ctrl_neg) {
                    g_triplets.push((b, cn, *gain));
                }
            }
            Element::Cccs {
                n_pos,
                n_neg,
                ctrl_elem_id,
                gain,
                ..
            } => {
                let bc = branch_map[ctrl_elem_id];
                if let Some(pi) = node_idx(*n_pos) {
                    g_triplets.push((pi, bc, *gain));
                }
                if let Some(ni) = node_idx(*n_neg) {
                    g_triplets.push((ni, bc, -*gain));
                }
            }
            Element::Ccvs {
                id,
                n_pos,
                n_neg,
                ctrl_elem_id,
                rm_ohm,
            } => {
                let b = branch_map[id];
                let bc = branch_map[ctrl_elem_id];
                if let Some(pi) = node_idx(*n_pos) {
                    g_triplets.push((pi, b, 1.0));
                    g_triplets.push((b, pi, 1.0));
                }
                if let Some(ni) = node_idx(*n_neg) {
                    g_triplets.push((ni, b, -1.0));
                    g_triplets.push((b, ni, -1.0));
                }
                g_triplets.push((b, bc, -*rm_ohm));
            }
            Element::IdealWire { id, n_pos, n_neg } => {
                let b = branch_map[id];
                if let Some(pi) = node_idx(*n_pos) {
                    g_triplets.push((pi, b, 1.0));
                    g_triplets.push((b, pi, 1.0));
                }
                if let Some(ni) = node_idx(*n_neg) {
                    g_triplets.push((ni, b, -1.0));
                    g_triplets.push((b, ni, -1.0));
                }
            }
        }
    }

    if let GminPolicy::DcIslandShunt(gmin_s) = gmin_policy {
        for &node in &report.gmin_shunt_nodes {
            if let Some(idx) = node_idx(node) {
                g_triplets.push((idx, idx, gmin_s));
            }
        }
    }

    let external_nodes: BTreeSet<NodeId> = expanded
        .user_nodes
        .into_iter()
        .filter(|&n| n != NodeId::GND)
        .collect();

    Ok(CompiledMna {
        num_nodes,
        user_nodes: expanded.user_node_count,
        external_nodes,
        num_branches,
        dim,
        warnings: report.warnings,
        gmin_shunt_nodes: report.gmin_shunt_nodes,
        dynamic_mask,
        branch_map,
        missing_evidence,
        g_triplets,
        c_triplets,
        ind_q_loss,
        sources,
        caps,
        inds,
        expanded_elements: expanded.elements,
    })
}

#[derive(Debug, Clone)]
pub struct DcSolution {
    pub x: Vec<f64>,
    pub user_nodes: usize,
    pub diagnostics: SolveDiagnostics,
    pub warnings: Vec<TopologyWarning>,
    pub evidence: ScopeEvidence,
}

impl DcSolution {
    /// Fallible external-node voltage lookup validating against `CompiledMna`'s external node table.
    pub fn try_node_voltage(&self, mna: &CompiledMna, node: NodeId) -> Result<f64, MnaError> {
        match mna.node_var_checked(node)? {
            None => Ok(0.0),
            Some(idx) => self.x.get(idx).copied().ok_or_else(|| {
                MnaError::InvalidConfig(format!(
                    "DC solution vector too short for node NodeId({})",
                    node.0
                ))
            }),
        }
    }

    /// Bounds-checked node voltage lookup (never reads branch currents as voltage and never panics).
    pub fn node_voltage_checked(&self, node: NodeId) -> Option<f64> {
        if node.0 == 0 {
            Some(0.0)
        } else if node.0 <= self.user_nodes {
            self.x.get(node.0 - 1).copied()
        } else {
            None
        }
    }

    pub fn node_voltage(&self, node: NodeId) -> f64 {
        self.node_voltage_checked(node).unwrap_or(f64::NAN)
    }

    pub fn branch_current(&self, mna: &CompiledMna, elem_id: &str) -> Option<f64> {
        mna.branch_var(elem_id).and_then(|idx| self.x.get(idx).copied())
    }
}

/// Solve DC operating point `G * x = b_dc`.
pub fn solve_dc(mna: &CompiledMna, cfg: &LinearSolverConfig) -> Result<DcSolution, MnaError> {
    let g_csc = CscMatrix::from_triplets(mna.dim, &mna.g_triplets)?;
    let factor = LinearFactor::factor_csc(&g_csc, cfg)?;
    let rhs = mna.eval_dc_rhs();
    let (x, diagnostics) = factor.solve(&rhs, cfg)?;
    Ok(DcSolution {
        x,
        user_nodes: mna.user_nodes,
        diagnostics,
        warnings: mna.warnings.clone(),
        evidence: ScopeEvidence::default_linear(mna.missing_evidence.clone()),
    })
}

#[derive(Debug, Clone)]
pub struct AcPoint {
    pub freq_hz: f64,
    pub x: Vec<Complex64>,
    pub user_nodes: usize,
    pub diagnostics: SolveDiagnostics,
}

impl AcPoint {
    pub fn try_node_voltage(&self, mna: &CompiledMna, node: NodeId) -> Result<Complex64, MnaError> {
        match mna.node_var_checked(node)? {
            None => Ok(Complex64::ZERO),
            Some(idx) => self.x.get(idx).copied().ok_or_else(|| {
                MnaError::InvalidConfig(format!(
                    "AC solution vector too short for node NodeId({})",
                    node.0
                ))
            }),
        }
    }

    pub fn node_voltage_checked(&self, node: NodeId) -> Option<Complex64> {
        if node.0 == 0 {
            Some(Complex64::ZERO)
        } else if node.0 <= self.user_nodes {
            self.x.get(node.0 - 1).copied()
        } else {
            None
        }
    }

    pub fn node_voltage(&self, node: NodeId) -> Complex64 {
        self.node_voltage_checked(node)
            .unwrap_or(Complex64::new(f64::NAN, f64::NAN))
    }

    pub fn branch_current(&self, mna: &CompiledMna, elem_id: &str) -> Option<Complex64> {
        mna.branch_var(elem_id).and_then(|idx| self.x.get(idx).copied())
    }
}

#[derive(Debug, Clone)]
pub struct AcSweepResult {
    pub points: Vec<AcPoint>,
    pub warnings: Vec<TopologyWarning>,
    pub evidence: ScopeEvidence,
}

/// Solve small-signal complex AC sweep `(G + R_Q(w) + j*w*C) * X(jw) = B_ac`.
pub fn solve_ac_sweep(
    mna: &CompiledMna,
    freqs_hz: &[f64],
    cfg: &LinearSolverConfig,
) -> Result<AcSweepResult, MnaError> {
    let rhs = mna.eval_ac_rhs();
    let mut points = Vec::with_capacity(freqs_hz.len());
    for &f in freqs_hz {
        if !(f.is_finite() && f >= 0.0 && (2.0 * std::f64::consts::PI * f).is_finite()) {
            return Err(MnaError::InvalidConfig(format!(
                "invalid AC frequency {f}"
            )));
        }
        let mat = mna.build_ac_matrix(f)?;
        let factor = LinearFactor::factor_csc(&mat, cfg)?;
        let (x, diagnostics) = factor.solve(&rhs, cfg)?;
        points.push(AcPoint {
            freq_hz: f,
            x,
            user_nodes: mna.user_nodes,
            diagnostics,
        });
    }
    Ok(AcSweepResult {
        points,
        warnings: mna.warnings.clone(),
        evidence: ScopeEvidence::default_linear(mna.missing_evidence.clone()),
    })
}

/// Exact TR-BDF2 constants (`1510.04303` §3, `gamma = 2 - sqrt(2)`).
pub const TRBDF2_GAMMA: f64 = 2.0 - std::f64::consts::SQRT_2;
pub const TRBDF2_D: f64 = TRBDF2_GAMMA * 0.5;
pub const TRBDF2_A: f64 = 1.0 / (TRBDF2_GAMMA * (2.0 - TRBDF2_GAMMA));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FactorCacheKey {
    k_bits: u64,
    backend: SolverBackend,
    sparse_threshold: usize,
    ruiz_max_iters: usize,
    pivot_threshold_bits: u64,
    pivot_relative_bits: u64,
    singularity_tol_bits: u64,
}

impl FactorCacheKey {
    #[inline]
    fn new(k: f64, cfg: &LinearSolverConfig) -> Self {
        Self {
            k_bits: k.to_bits(),
            backend: cfg.backend,
            sparse_threshold: cfg.sparse_threshold,
            ruiz_max_iters: cfg.ruiz_max_iters,
            pivot_threshold_bits: cfg.pivot_threshold.to_bits(),
            pivot_relative_bits: cfg.pivot_relative.to_bits(),
            singularity_tol_bits: cfg.singularity_tol.to_bits(),
        }
    }
}

/// Reusable linear DAE system `C * dx/dt + G * x = s(t)` with exact single-LU `(G + k*C)` caching
/// keyed by `(k.to_bits(), solver_cfg)` and exact `(factor_count, solve_count)` telemetry.
#[derive(Debug, Clone)]
pub struct LinDaeSystem {
    pub dim: usize,
    g_triplets: Vec<(usize, usize, f64)>,
    c_triplets: Vec<(usize, usize, f64)>,
    g_rows: Vec<Vec<(usize, f64)>>,
    c_rows: Vec<Vec<(usize, f64)>>,
    cached_key: Option<FactorCacheKey>,
    cached_factor: Option<LinearFactor<f64>>,
    pub factor_count: usize,
    pub solve_count: usize,
}

impl LinDaeSystem {
    pub fn from_triplets(
        dim: usize,
        g_triplets: Vec<(usize, usize, f64)>,
        c_triplets: Vec<(usize, usize, f64)>,
    ) -> Result<Self, MnaError> {
        let g_csc = CscMatrix::from_triplets(dim, &g_triplets)?;
        let c_csc = CscMatrix::from_triplets(dim, &c_triplets)?;
        let mut g_rows = vec![Vec::new(); dim];
        let mut c_rows = vec![Vec::new(); dim];
        for col in 0..dim {
            for p in g_csc.col_ptr[col]..g_csc.col_ptr[col + 1] {
                g_rows[g_csc.row_idx[p]].push((col, g_csc.values[p]));
            }
            for p in c_csc.col_ptr[col]..c_csc.col_ptr[col + 1] {
                c_rows[c_csc.row_idx[p]].push((col, c_csc.values[p]));
            }
        }
        Ok(Self {
            dim,
            g_triplets,
            c_triplets,
            g_rows,
            c_rows,
            cached_key: None,
            cached_factor: None,
            factor_count: 0,
            solve_count: 0,
        })
    }

    pub fn from_compiled(mna: &CompiledMna) -> Result<Self, MnaError> {
        Self::from_triplets(mna.dim, mna.g_triplets.clone(), mna.c_triplets.clone())
    }

    pub fn reset_counters(&mut self) {
        self.factor_count = 0;
        self.solve_count = 0;
    }

    pub fn invalidate_cache(&mut self) {
        self.cached_key = None;
        self.cached_factor = None;
    }

    /// Compute `C * x`.
    pub fn mass(&self, x: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0f64; self.dim];
        for r in 0..self.dim {
            let mut sum = 0.0f64;
            for &(c, v) in &self.c_rows[r] {
                sum += v * x[c];
            }
            out[r] = sum;
        }
        out
    }

    /// Compute `s - G * x`.
    pub fn rhs_minus_gx(&self, s: &[f64], x: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0f64; self.dim];
        for r in 0..self.dim {
            let mut sum = s[r];
            for &(c, v) in &self.g_rows[r] {
                sum -= v * x[c];
            }
            out[r] = sum;
        }
        out
    }

    fn ensure_factor(&mut self, k: f64, cfg: &LinearSolverConfig) -> Result<(), MnaError> {
        if !(k.is_finite() && k > 0.0) {
            return Err(MnaError::InvalidConfig(format!("invalid DAE scale k={k}")));
        }
        let key = FactorCacheKey::new(k, cfg);
        if self.cached_key == Some(key) && self.cached_factor.is_some() {
            return Ok(());
        }
        let mut trips = Vec::with_capacity(self.g_triplets.len() + self.c_triplets.len());
        trips.extend_from_slice(&self.g_triplets);
        for &(r, c, v) in &self.c_triplets {
            let kv = k * v;
            if !kv.is_finite() {
                return Err(MnaError::NonFiniteStamp { row: r, col: c });
            }
            trips.push((r, c, kv));
        }
        let mat = CscMatrix::from_triplets(self.dim, &trips)?;
        let factor = LinearFactor::factor_csc(&mat, cfg)?;
        self.cached_key = Some(key);
        self.cached_factor = Some(factor);
        self.factor_count += 1;
        Ok(())
    }

    fn solve_cached(&mut self, rhs: &[f64], cfg: &LinearSolverConfig) -> Result<Vec<f64>, MnaError> {
        let factor = self
            .cached_factor
            .as_ref()
            .ok_or_else(|| MnaError::InvalidConfig("no cached LU factor".to_string()))?;
        let (x, _) = factor.solve(rhs, cfg)?;
        self.solve_count += 1;
        Ok(x)
    }
}

/// Pure trial step for TR-BDF2 (or 1-step Backward Euler when `be == true`).
///
/// Strictly matches `1510.04303` / Codex B1 §5:
/// - Does NOT mutate accepted state `x`.
/// - When `be == true`: solves `(G + C/h) x1 = s1 + C x / h`, returning `Ok((x1, None))`.
/// - When `be == false`: shares a single LU factorization of `K = G + (1/(d*h)) C` for
///   Stage 1 (TR), Stage 2 (BDF2), and stiff-filtered LTE `K e = (Fm - F0 - g*(F1 - F0))/(3*d)`,
///   yielding exact `(factor, solve) == (1, 3)` on a fresh step!
pub fn trbdf2_trial(
    sys: &mut LinDaeSystem,
    x: &[f64],
    s: [&[f64]; 3],
    h: f64,
    be: bool,
    cfg: &LinearSolverConfig,
) -> Result<(Vec<f64>, Option<Vec<f64>>), MnaError> {
    trbdf2_trial_inner(sys, x, s, h, be, true, cfg)
}

fn trbdf2_trial_inner(
    sys: &mut LinDaeSystem,
    x: &[f64],
    [s0, sm, s1]: [&[f64]; 3],
    h: f64,
    be: bool,
    compute_lte: bool,
    cfg: &LinearSolverConfig,
) -> Result<(Vec<f64>, Option<Vec<f64>>), MnaError> {
    let n = sys.dim;
    if x.len() != n || s0.len() != n || sm.len() != n || s1.len() != n {
        return Err(MnaError::InvalidConfig("DAE vector length mismatch".to_string()));
    }
    let g = TRBDF2_GAMMA;
    let d = TRBDF2_D;
    let a = TRBDF2_A;
    let k = if be { 1.0 / h } else { 1.0 / (d * h) };
    if !(h > 0.0 && h.is_finite() && k.is_finite()) {
        return Err(MnaError::TimestepUnderflow { t: 0.0, h });
    }

    sys.ensure_factor(k, cfg)?;
    let u = sys.mass(x);
    let mut r = vec![0.0f64; n];

    if be {
        for j in 0..n {
            r[j] = s1[j] + k * u[j];
        }
        let x1 = sys.solve_cached(&r, cfg)?;
        return Ok((x1, None));
    }

    let f0 = sys.rhs_minus_gx(s0, x);
    for j in 0..n {
        r[j] = sm[j] + k * u[j] + f0[j];
    }
    let y = sys.solve_cached(&r, cfg)?;
    let v = sys.mass(&y);
    for j in 0..n {
        r[j] = s1[j] + k * (v[j] + (a - 1.0) * (v[j] - u[j]));
    }
    let z = sys.solve_cached(&r, cfg)?;

    if !compute_lte {
        return Ok((z, None));
    }

    let fm = sys.rhs_minus_gx(sm, &y);
    let f1 = sys.rhs_minus_gx(s1, &z);
    let inv_3d = 1.0 / (3.0 * d);
    for j in 0..n {
        r[j] = (fm[j] - f0[j] - g * (f1[j] - f0[j])) * inv_3d;
    }
    let e = sys.solve_cached(&r, cfg)?;
    Ok((z, Some(e)))
}

fn trapezoidal_trial(
    sys: &mut LinDaeSystem,
    x: &[f64],
    s0: &[f64],
    s1: &[f64],
    h: f64,
    cfg: &LinearSolverConfig,
) -> Result<Vec<f64>, MnaError> {
    let n = sys.dim;
    let k = 2.0 / h;
    if !(h > 0.0 && h.is_finite() && k.is_finite()) {
        return Err(MnaError::TimestepUnderflow { t: 0.0, h });
    }
    sys.ensure_factor(k, cfg)?;
    let u = sys.mass(x);
    let f0 = sys.rhs_minus_gx(s0, x);
    let mut r = vec![0.0f64; n];
    for j in 0..n {
        r[j] = s1[j] + k * u[j] + f0[j];
    }
    sys.solve_cached(&r, cfg)
}

struct PotDsu {
    parent: Vec<usize>,
    /// `diff[x] = v(x) - v(parent[x])`
    diff: Vec<f64>,
    /// Constraint branch IDs that linked each component (for clear conflict witnesses).
    edges_in_root: Vec<Vec<String>>,
}

impl PotDsu {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
            diff: vec![0.0; n],
            edges_in_root: vec![Vec::new(); n],
        }
    }

    fn find(&mut self, orig: usize) -> (usize, f64) {
        let mut x = orig;
        let mut trail = Vec::new();
        while self.parent[x] != x {
            trail.push(x);
            x = self.parent[x];
        }
        let root = x;
        for &node in trail.iter().rev() {
            let p = self.parent[node];
            self.diff[node] += self.diff[p];
            self.parent[node] = root;
        }
        (root, self.diff[orig])
    }

    /// Enforce `v(a) - v(b) = v_ab`. Returns `Ok(true)` if newly linked, `Ok(false)` if already
    /// implied consistently, or `Err((implied_v, witness_ids))` on numerical contradiction.
    fn union_voltage(
        &mut self,
        a: usize,
        b: usize,
        v_ab: f64,
        elem_id: &str,
    ) -> Result<bool, (f64, Vec<String>)> {
        let (ra, da) = self.find(a);
        let (rb, db) = self.find(b);
        if ra == rb {
            let implied = da - db;
            let tol = 1e-6 * v_ab.abs().max(implied.abs()).max(1.0);
            if (implied - v_ab).abs() > tol {
                let mut witness = self.edges_in_root[ra].clone();
                witness.push(elem_id.to_string());
                return Err((implied, witness));
            }
            return Ok(false);
        }
        self.parent[ra] = rb;
        self.diff[ra] = v_ab - da + db;
        let mut moved = std::mem::take(&mut self.edges_in_root[ra]);
        self.edges_in_root[rb].append(&mut moved);
        self.edges_in_root[rb].push(elem_id.to_string());
        Ok(true)
    }
}

/// Build consistent `t = 0+` state vector when UIC (`use_dc_op_init == false`) or explicit
/// capacitor `v_init` / inductor `i_init` are used:
/// - Prioritizes explicit capacitor `v_init` independently of declaration order via `PotDsu`,
///   rejecting conflicting explicit voltage loops with constraint witnesses.
/// - Identifies L-I cutset (tree) inductors on `G_{R,C,V}` so unspecified `i_init` solves for
///   KCL-consistent current while explicit `i_init` conflicts are strictly rejected.
/// - Never silently falls back to an all-zero state vector on failure.
fn compute_uic_initial_state(
    mna: &CompiledMna,
    cfg: &LinearSolverConfig,
) -> Result<Vec<f64>, MnaError> {
    let n_nodes = mna.num_nodes + 1;

    // 1. Identify which inductors bridge L-I cutsets across G_{R,C,V}.
    let mut rcv_parent: Vec<usize> = (0..n_nodes).collect();
    let rcv_find = |p: &mut [usize], mut x: usize| -> usize {
        while p[x] != x {
            p[x] = p[p[x]];
            x = p[x];
        }
        x
    };
    let mut rcv_union = |a: usize, b: usize| -> bool {
        let ra = rcv_find(&mut rcv_parent, a);
        let rb = rcv_find(&mut rcv_parent, b);
        if ra == rb {
            false
        } else {
            rcv_parent[rb] = ra;
            true
        }
    };
    for e in &mna.expanded_elements {
        match e {
            Element::Resistor { n_pos, n_neg, .. }
            | Element::Capacitor { n_pos, n_neg, .. }
            | Element::VoltageSource { n_pos, n_neg, .. }
            | Element::Vcvs { n_pos, n_neg, .. }
            | Element::Ccvs { n_pos, n_neg, .. }
            | Element::IdealWire { n_pos, n_neg, .. } => {
                rcv_union(n_pos.0, n_neg.0);
            }
            Element::Vccs {
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                gm_s,
                ..
            } if *gm_s != 0.0
                && n_pos != n_neg
                && ((n_pos == ctrl_pos && n_neg == ctrl_neg)
                    || (n_pos == ctrl_neg && n_neg == ctrl_pos)) =>
            {
                rcv_union(n_pos.0, n_neg.0);
            }
            _ => {}
        }
    }

    // Prefer unspecified-i_init inductors as tree edges first, then explicit-i_init inductors if forced.
    let mut ind_is_tree = vec![false; mna.inds.len()];
    for pass_explicit in [false, true] {
        for (idx, ind) in mna.inds.iter().enumerate() {
            if ind.i_init.is_some() != pass_explicit {
                continue;
            }
            let a = ind.n_pos.map_or(0, |i| i + 1);
            let b = ind.n_neg.map_or(0, |i| i + 1);
            if rcv_union(a, b) {
                ind_is_tree[idx] = true;
            }
        }
    }

    // 2. Assemble base algebraic matrix: co-tree inductors are clamped to i_L = i_init.unwrap_or(0),
    // while tree inductors keep their constitutive branch row (v_pos - v_neg = 0) so KCL determines i_L.
    let mut trips: Vec<(usize, usize, f64)> =
        Vec::with_capacity(mna.g_triplets.len() + mna.caps.len() * 4);
    let mut clamped_ind_rows = vec![false; mna.dim];
    for (idx, ind) in mna.inds.iter().enumerate() {
        if !ind_is_tree[idx] {
            clamped_ind_rows[ind.branch_idx] = true;
        }
    }
    for &(r, c, v) in &mna.g_triplets {
        if !clamped_ind_rows[r] {
            trips.push((r, c, v));
        }
    }
    let mut rhs = mna.eval_tran_rhs(0.0, false);
    for (idx, ind) in mna.inds.iter().enumerate() {
        if !ind_is_tree[idx] {
            trips.push((ind.branch_idx, ind.branch_idx, 1.0));
            rhs[ind.branch_idx] = ind.i_init.unwrap_or(0.0);
        }
    }

    // 3. Weighted PotDsu for independent voltage sources, ideal wires, and capacitors (order-independent!).
    let mut pot = PotDsu::new(n_nodes);
    let mut v_struct_parent: Vec<usize> = (0..n_nodes).collect();
    let v_find = |p: &mut [usize], mut x: usize| -> usize {
        while p[x] != x {
            p[x] = p[p[x]];
            x = p[x];
        }
        x
    };
    let mut v_union = |a: usize, b: usize| -> bool {
        let ra = v_find(&mut v_struct_parent, a);
        let rb = v_find(&mut v_struct_parent, b);
        if ra == rb {
            false
        } else {
            v_struct_parent[rb] = ra;
            true
        }
    };

    for e in &mna.expanded_elements {
        match e {
            Element::VoltageSource {
                id,
                n_pos,
                n_neg,
                tran,
                ..
            } => {
                let v0 = tran.eval(0.0, false);
                v_union(n_pos.0, n_neg.0);
                if let Err((implied, witness)) = pot.union_voltage(n_pos.0, n_neg.0, v0, id) {
                    return Err(MnaError::InconsistentInitialCondition {
                        detail: format!(
                            "voltage source '{id}' at t=0+ ({v0:.6e} V) conflicts with constrained loop ({implied:.6e} V)"
                        ),
                        witness,
                    });
                }
            }
            Element::IdealWire { id, n_pos, n_neg } => {
                v_union(n_pos.0, n_neg.0);
                if let Err((implied, witness)) = pot.union_voltage(n_pos.0, n_neg.0, 0.0, id) {
                    return Err(MnaError::InconsistentInitialCondition {
                        detail: format!(
                            "ideal wire '{id}' conflicts with constrained loop ({implied:.6e} V)"
                        ),
                        witness,
                    });
                }
            }
            Element::Vcvs { n_pos, n_neg, .. } | Element::Ccvs { n_pos, n_neg, .. } => {
                v_union(n_pos.0, n_neg.0);
            }
            _ => {}
        }
    }

    let mut aug_dim = mna.dim;
    // Pass 1: Process ALL explicit capacitor v_init FIRST (independent of element declaration order).
    for cap in &mna.caps {
        let Some(v0) = cap.v_init else { continue };
        let a = cap.n_pos.map_or(0, |i| i + 1);
        let b = cap.n_neg.map_or(0, |i| i + 1);
        match pot.union_voltage(a, b, v0, &cap.id) {
            Err((implied, witness)) => {
                return Err(MnaError::InconsistentInitialCondition {
                    detail: format!(
                        "explicit capacitor '{}' v_init={v0:.6e} V conflicts with constrained voltage {implied:.6e} V",
                        cap.id
                    ),
                    witness,
                });
            }
            Ok(false) => continue, // Already implied consistently by Vs/other explicit caps
            Ok(true) => {
                if !v_union(a, b) {
                    // Linked through VCVS/CCVS: do not add redundant voltage row; verify post-solve!
                    continue;
                }
                let row = aug_dim;
                aug_dim += 1;
                if let Some(pi) = cap.n_pos {
                    trips.push((pi, row, 1.0));
                    trips.push((row, pi, 1.0));
                }
                if let Some(ni) = cap.n_neg {
                    trips.push((ni, row, -1.0));
                    trips.push((row, ni, -1.0));
                }
                rhs.push(v0);
            }
        }
    }

    // Pass 2: Process unspecified capacitor v_init (default 0 V) ONLY if not already constrained.
    for cap in &mna.caps {
        if cap.v_init.is_some() {
            continue;
        }
        let a = cap.n_pos.map_or(0, |i| i + 1);
        let b = cap.n_neg.map_or(0, |i| i + 1);
        if !v_union(a, b) {
            continue;
        }
        let _ = pot.union_voltage(a, b, 0.0, &cap.id);
        let row = aug_dim;
        aug_dim += 1;
        if let Some(pi) = cap.n_pos {
            trips.push((pi, row, 1.0));
            trips.push((row, pi, 1.0));
        }
        if let Some(ni) = cap.n_neg {
            trips.push((ni, row, -1.0));
            trips.push((row, ni, -1.0));
        }
        rhs.push(0.0);
    }

    // 4. Factor & solve augmented UIC system: NEVER silently return zeros on failure!
    let mat = CscMatrix::from_triplets(aug_dim, &trips)?;
    let (sol, _) = LinearFactor::factor_csc(&mat, cfg)
        .and_then(|f| f.solve(&rhs, cfg))
        .map_err(|e| {
            let mut witness: Vec<String> = mna
                .caps
                .iter()
                .filter(|c| c.v_init.is_some())
                .map(|c| c.id.clone())
                .collect();
            witness.extend(
                mna.inds
                    .iter()
                    .filter(|i| i.i_init.is_some())
                    .map(|i| i.id.clone()),
            );
            MnaError::InconsistentInitialCondition {
                detail: format!("UIC initial state solve failed: {e}"),
                witness,
            }
        })?;

    if sol.len() < mna.dim || !sol[..mna.dim].iter().all(|v| v.is_finite()) {
        return Err(MnaError::InconsistentInitialCondition {
            detail: "UIC initial state produced non-finite values".to_string(),
            witness: Vec::new(),
        });
    }
    let x0 = sol[..mna.dim].to_vec();

    // 5. Post-solve verification of all explicit capacitor v_init, inductor i_init, and voltage sources.
    for cap in &mna.caps {
        if let Some(v_req) = cap.v_init {
            let vp = cap.n_pos.map_or(0.0, |i| x0[i]);
            let vn = cap.n_neg.map_or(0.0, |i| x0[i]);
            let v_actual = vp - vn;
            let tol = 1e-6 * v_req.abs().max(v_actual.abs()).max(1.0);
            if (v_actual - v_req).abs() > tol {
                return Err(MnaError::InconsistentInitialCondition {
                    detail: format!(
                        "explicit capacitor '{}' v_init={v_req:.6e} V conflicts with consistent t=0+ voltage {v_actual:.6e} V",
                        cap.id
                    ),
                    witness: vec![cap.id.clone()],
                });
            }
        }
    }
    for ind in &mna.inds {
        if let Some(i_req) = ind.i_init {
            let i_actual = x0[ind.branch_idx];
            let tol = 1e-6 * i_req.abs().max(i_actual.abs()).max(1.0);
            if (i_actual - i_req).abs() > tol {
                let mut witness = vec![ind.id.clone()];
                for other in &mna.inds {
                    if other.id != ind.id && other.i_init.is_some() {
                        witness.push(other.id.clone());
                    }
                }
                return Err(MnaError::InconsistentInitialCondition {
                    detail: format!(
                        "explicit inductor '{}' i_init={i_req:.6e} A conflicts with KCL-consistent current {i_actual:.6e} A",
                        ind.id
                    ),
                    witness,
                });
            }
        }
    }

    Ok(x0)
}

#[derive(Debug, Clone)]
pub struct TransientSample {
    pub t: f64,
    pub x: Vec<f64>,
    pub user_nodes: usize,
}

impl TransientSample {
    pub fn try_node_voltage(&self, mna: &CompiledMna, node: NodeId) -> Result<f64, MnaError> {
        match mna.node_var_checked(node)? {
            None => Ok(0.0),
            Some(idx) => self.x.get(idx).copied().ok_or_else(|| {
                MnaError::InvalidConfig(format!(
                    "transient sample vector too short for node NodeId({})",
                    node.0
                ))
            }),
        }
    }

    pub fn node_voltage_checked(&self, node: NodeId) -> Option<f64> {
        if node.0 == 0 {
            Some(0.0)
        } else if node.0 <= self.user_nodes {
            self.x.get(node.0 - 1).copied()
        } else {
            None
        }
    }

    pub fn node_voltage(&self, node: NodeId) -> f64 {
        self.node_voltage_checked(node).unwrap_or(f64::NAN)
    }

    pub fn branch_current(&self, mna: &CompiledMna, elem_id: &str) -> Option<f64> {
        mna.branch_var(elem_id).and_then(|idx| self.x.get(idx).copied())
    }
}

#[derive(Debug, Clone)]
pub struct TransientResult {
    pub samples: Vec<TransientSample>,
    pub accepted_steps: usize,
    pub rejected_steps: usize,
    pub factor_count: usize,
    pub solve_count: usize,
    pub warnings: Vec<TopologyWarning>,
    pub evidence: ScopeEvidence,
}

fn compute_lte_ratio(
    mna: &CompiledMna,
    x0: &[f64],
    x1: &[f64],
    err: &[f64],
    cfg: &TransientConfig,
) -> (f64, usize) {
    let mut max_ratio = 0.0f64;
    let mut worst_var = 0usize;
    let mut has_dyn = false;
    for i in 0..mna.dim {
        if !mna.dynamic_mask[i] {
            continue;
        }
        has_dyn = true;
        if !x1[i].is_finite() || !err[i].is_finite() {
            return (f64::INFINITY, i);
        }
        let atol = if i < mna.num_nodes {
            cfg.vntol
        } else {
            cfg.abstol
        };
        let scale = atol + cfg.reltol * x0[i].abs().max(x1[i].abs());
        let ratio = err[i].abs() / scale.max(cfg.chgtol);
        if !ratio.is_finite() {
            return (f64::INFINITY, i);
        }
        if ratio > max_ratio {
            max_ratio = ratio;
            worst_var = i;
        }
    }
    if !has_dyn {
        for i in 0..mna.dim {
            if !x1[i].is_finite() || !err[i].is_finite() {
                return (f64::INFINITY, i);
            }
            let atol = if i < mna.num_nodes {
                cfg.vntol
            } else {
                cfg.abstol
            };
            let scale = atol + cfg.reltol * x0[i].abs().max(x1[i].abs());
            let ratio = err[i].abs() / scale.max(1e-30);
            if !ratio.is_finite() {
                return (f64::INFINITY, i);
            }
            if ratio > max_ratio {
                max_ratio = ratio;
                worst_var = i;
            }
        }
    }
    (max_ratio, worst_var)
}

fn validate_transient_config(cfg: &TransientConfig) -> Result<(), MnaError> {
    if !(cfg.t_stop.is_finite() && cfg.t_stop > 0.0) {
        return Err(MnaError::InvalidConfig(
            "t_stop must be finite and > 0".to_string(),
        ));
    }
    if !(cfg.h_init.is_finite() && cfg.h_init > 0.0) {
        return Err(MnaError::InvalidConfig(
            "h_init must be finite and > 0".to_string(),
        ));
    }
    if !(cfg.h_min.is_finite() && cfg.h_min > 0.0) {
        return Err(MnaError::InvalidConfig(
            "h_min must be finite and > 0".to_string(),
        ));
    }
    if !(cfg.h_max.is_finite() && cfg.h_max > 0.0) {
        return Err(MnaError::InvalidConfig(
            "h_max must be finite and > 0".to_string(),
        ));
    }
    if cfg.h_min > cfg.h_init || cfg.h_init > cfg.h_max {
        return Err(MnaError::InvalidConfig(format!(
            "transient step bounds require 0 < h_min <= h_init <= h_max (got h_min={:.3e}, h_init={:.3e}, h_max={:.3e})",
            cfg.h_min, cfg.h_init, cfg.h_max
        )));
    }
    if !(cfg.reltol.is_finite()
        && cfg.reltol >= 0.0
        && cfg.vntol.is_finite()
        && cfg.vntol >= 0.0
        && cfg.abstol.is_finite()
        && cfg.abstol >= 0.0
        && cfg.chgtol.is_finite()
        && cfg.chgtol >= 0.0)
    {
        return Err(MnaError::InvalidConfig(
            "transient tolerances must be finite and >= 0".to_string(),
        ));
    }
    if cfg.max_memory_bytes == 0 {
        return Err(MnaError::InvalidConfig(
            "max_memory_bytes must be > 0".to_string(),
        ));
    }
    Ok(())
}

/// Run time-domain transient simulation with TR-BDF2 (default), Trapezoidal, or Backward Euler.
pub fn solve_transient(
    mna: &CompiledMna,
    cfg: &TransientConfig,
) -> Result<TransientResult, MnaError> {
    validate_transient_config(cfg)?;
    let h_min = cfg.h_min;
    let h_max = cfg.h_max;
    let stride = cfg.out_stride.max(1);

    let sample_bytes = mna
        .dim
        .checked_mul(std::mem::size_of::<f64>())
        .and_then(|b| b.checked_add(std::mem::size_of::<TransientSample>()))
        .ok_or_else(|| MnaError::MemoryBudgetExceeded {
            requested_bytes: usize::MAX,
            budget_bytes: cfg.max_memory_bytes,
            context: "transient sample byte size overflow".to_string(),
        })?;
    if cfg.fixed_step {
        let est_steps_f = (cfg.t_stop / cfg.h_init).ceil();
        if est_steps_f.is_finite() && est_steps_f >= 0.0 && est_steps_f <= (usize::MAX as f64) {
            let est_stored = ((est_steps_f as usize) / stride).saturating_add(2);
            let est_bytes = est_stored.saturating_mul(sample_bytes);
            if est_bytes > cfg.max_memory_bytes {
                return Err(MnaError::MemoryBudgetExceeded {
                    requested_bytes: est_bytes,
                    budget_bytes: cfg.max_memory_bytes,
                    context: format!(
                        "transient trajectory (dim={}, est_samples={est_stored})",
                        mna.dim
                    ),
                });
            }
        }
    }

    let has_explicit_ic = mna.caps.iter().any(|c| c.v_init.is_some())
        || mna.inds.iter().any(|i| i.i_init.is_some());

    let mut x = if cfg.use_dc_op_init && !has_explicit_ic {
        solve_dc(mna, &cfg.solver)?.x
    } else {
        compute_uic_initial_state(mna, &cfg.solver)?
    };

    let mut sys = LinDaeSystem::from_compiled(mna)?;

    let mut stored_bytes = sample_bytes;
    if stored_bytes > cfg.max_memory_bytes {
        return Err(MnaError::MemoryBudgetExceeded {
            requested_bytes: stored_bytes,
            budget_bytes: cfg.max_memory_bytes,
            context: format!("transient initial sample (dim={})", mna.dim),
        });
    }
    let mut samples = Vec::new();
    samples.push(TransientSample {
        t: 0.0,
        x: x.clone(),
        user_nodes: mna.user_nodes,
    });

    let mut t = 0.0f64;
    let mut h = cfg.h_init.min(cfg.t_stop);
    let mut accepted = 0usize;
    let mut rejected = 0usize;
    let mut fixed_grid_aligned = cfg.fixed_step;
    let mut be_remaining = if cfg.method == TransientMethod::BackwardEuler {
        usize::MAX
    } else {
        cfg.be_startup_steps
    };

    let stop_tol = 16.0 * f64::EPSILON * cfg.t_stop;
    while t < cfg.t_stop && (cfg.t_stop - t) > stop_tol {
        if accepted + rejected >= cfg.max_steps {
            return Err(MnaError::TimestepUnderflow { t, h });
        }

        let h_prop = if cfg.fixed_step {
            cfg.h_init
        } else {
            h.clamp(h_min, h_max)
        };

        // Determine the earliest hard ceiling among the next waveform breakpoint and `t_stop`.
        // A later `t_stop` NEVER overwrites an earlier breakpoint!
        let next_bp = mna.next_breakpoint_after(t, cfg.t_stop);
        let (t_ceil, ceil_bp, ceil_is_end) = match next_bp {
            Some(bp) => {
                let end_tol = 32.0 * f64::EPSILON * cfg.t_stop;
                if (cfg.t_stop - bp.time).abs() <= end_tol {
                    (cfg.t_stop, Some(bp), true)
                } else {
                    (bp.time, Some(bp), false)
                }
            }
            None => (cfg.t_stop, None, true),
        };

        let t_prop = if fixed_grid_aligned {
            ((accepted + 1) as f64) * cfg.h_init
        } else {
            t + h_prop
        };
        let ceil_tol = 32.0 * f64::EPSILON * t_ceil.abs();

        let (t_next, mut h_step, hitting_bp, hitting_end) = if t_prop >= t_ceil - ceil_tol {
            let mut hs = t_ceil - t;
            // On an unshifted fixed-step grid, absorb <=64-ULP subtraction drift at `t_stop`
            // so exact integer-multiple grids keep single-LU reuse.
            if fixed_grid_aligned
                && ceil_is_end
                && (hs - cfg.h_init).abs() <= 64.0 * f64::EPSILON * cfg.t_stop.max(cfg.h_init)
            {
                hs = cfg.h_init;
            }
            (t_ceil, hs, ceil_bp, ceil_is_end)
        } else if !cfg.fixed_step
            && (t_ceil - t_prop) < 0.25 * h_prop
            && 0.5 * (t_ceil - t) >= h_min
        {
            // Avoid a tiny sliver step right before a breakpoint or `t_stop`.
            let half = 0.5 * (t_ceil - t);
            (t + half, half, None, false)
        } else {
            let hs = if fixed_grid_aligned {
                cfg.h_init
            } else {
                t_prop - t
            };
            (t_prop, hs, None, false)
        };

        if !(h_step.is_finite() && h_step > 0.0 && t_next > t) {
            return Err(MnaError::TimestepUnderflow { t, h: h_step });
        }
        // Keep `h_step` strictly aligned with `t_next - t` whenever off the fixed grid.
        if !fixed_grid_aligned {
            h_step = t_next - t;
        }

        let use_be = cfg.method == TransientMethod::BackwardEuler || be_remaining > 0;
        let s0 = mna.eval_tran_rhs(t, false);
        let s1_left = hitting_bp.is_some_and(|bp| bp.discontinuous);
        let s1 = mna.eval_tran_rhs(t_next, s1_left);

        let step_res: Result<(Vec<f64>, Option<Vec<f64>>), MnaError> = if use_be {
            trbdf2_trial_inner(&mut sys, &x, [&s0, &s1, &s1], h_step, true, false, &cfg.solver)
        } else {
            match cfg.method {
                TransientMethod::TrBdf2 => {
                    let t_mid = t + TRBDF2_GAMMA * h_step;
                    let sm = mna.eval_tran_rhs(t_mid, false);
                    let need_lte = !cfg.fixed_step;
                    trbdf2_trial_inner(
                        &mut sys,
                        &x,
                        [&s0, &sm, &s1],
                        h_step,
                        false,
                        need_lte,
                        &cfg.solver,
                    )
                }
                TransientMethod::Trapezoidal => {
                    trapezoidal_trial(&mut sys, &x, &s0, &s1, h_step, &cfg.solver)
                        .map(|z| (z, None))
                }
                TransientMethod::BackwardEuler => {
                    trbdf2_trial_inner(&mut sys, &x, [&s0, &s1, &s1], h_step, true, false, &cfg.solver)
                }
            }
        };

        let (x_cand, lte_opt) = match step_res {
            Ok(v) => v,
            Err(e) => {
                if cfg.fixed_step || h_step <= h_min * (1.0 + 1e-12) {
                    return Err(e);
                }
                rejected += 1;
                h = (h_step * 0.5).max(h_min);
                continue;
            }
        };

        if let Some((bad_idx, _)) = x_cand.iter().enumerate().find(|(_, v)| !v.is_finite()) {
            if cfg.fixed_step || h_step <= h_min * (1.0 + 1e-12) {
                return Err(MnaError::StepTooSmall {
                    t,
                    h: h_step,
                    eta: f64::INFINITY,
                    worst_var: bad_idx,
                });
            }
            rejected += 1;
            h = (h_step * 0.25).max(h_min);
            continue;
        }

        if let Some(ref lte_vec) = lte_opt {
            let (eta, worst_var) = compute_lte_ratio(mna, &x, &x_cand, lte_vec, cfg);
            // Check tolerance violation & finiteness FIRST; never silently accept an out-of-tolerance step at h_min!
            if !eta.is_finite() || eta > 1.0 {
                if h_step <= h_min * (1.0 + 1e-12) {
                    return Err(MnaError::StepTooSmall {
                        t,
                        h: h_step,
                        eta,
                        worst_var,
                    });
                }
                rejected += 1;
                let factor = if eta.is_finite() {
                    (0.85 * eta.powf(-1.0 / 3.0)).clamp(0.1, 0.5)
                } else {
                    0.25
                };
                let h_new = (h_step * factor).max(h_min);
                if h_new >= h_step {
                    return Err(MnaError::StepTooSmall {
                        t,
                        h: h_step,
                        eta,
                        worst_var,
                    });
                }
                h = h_new;
                continue;
            }
            if !cfg.fixed_step && hitting_bp.is_none() && !hitting_end {
                let mult = if eta <= 1e-18 {
                    2.0
                } else {
                    (0.9 * eta.powf(-1.0 / 3.0)).clamp(0.2, 2.0)
                };
                // Keep `h` unchanged within [0.9, 1.25] to maximize single-LU factor reuse!
                if !(0.9..=1.25).contains(&mult) {
                    h = (h_step * mult).clamp(h_min, h_max);
                }
            }
        }

        // Atomic commit of accepted step.
        x = x_cand;
        t = t_next;
        accepted += 1;
        if hitting_bp.is_some() && !hitting_end {
            fixed_grid_aligned = false;
        }
        if be_remaining > 0 && be_remaining != usize::MAX {
            be_remaining -= 1;
        }

        if accepted % stride == 0 || hitting_end {
            stored_bytes = stored_bytes.saturating_add(sample_bytes);
            if stored_bytes > cfg.max_memory_bytes {
                return Err(MnaError::MemoryBudgetExceeded {
                    requested_bytes: stored_bytes,
                    budget_bytes: cfg.max_memory_bytes,
                    context: format!("transient trajectory at step {accepted} (dim={})", mna.dim),
                });
            }
            samples.push(TransientSample {
                t,
                x: x.clone(),
                user_nodes: mna.user_nodes,
            });
        }

        if let Some(bp) = hitting_bp {
            if bp.discontinuous && cfg.method != TransientMethod::BackwardEuler {
                // Re-arm 1-step BE startup on the right side of a discontinuous jump!
                be_remaining = cfg.be_startup_steps.max(1);
                if !cfg.fixed_step {
                    h = (h * 0.1).max(h_min).min(cfg.h_init);
                }
            }
        }
    }

    Ok(TransientResult {
        samples,
        accepted_steps: accepted,
        rejected_steps: rejected,
        factor_count: sys.factor_count,
        solve_count: sys.solve_count,
        warnings: mna.warnings.clone(),
        evidence: ScopeEvidence::default_linear(mna.missing_evidence.clone()),
    })
}
