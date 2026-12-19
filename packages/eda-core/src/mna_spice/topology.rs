//! Parasitic expansion and pure-`std` DSU/BFS/DFS topology & Index-2 DAE prechecker.
//!
//! Combines `2604.20475` (controlled-source topological decoupling, Assumptions 1-3)
//! and `2604.06582` (EMT MNA Index-2 C-V loops and L-I cutsets) with explicit witness
//! reporting and zero silent fake-pass behavior.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::mna_spice::{
    AnalysisKind, Element, GminPolicy, MnaError, MnaErrorCode, NodeId, TopologyError,
    TopologyWarning, Waveform,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TopologyCheckMode {
    /// Standard board-level linear MNA check: hard-rejects all fatal loops/cutsets and
    /// controlled-source Index-2 traps; allows resistive-branch 0V sense `Vs` with a warning.
    BoardLinear,
    /// Literal `2604.20475` Assumption 3 enforcement: also rejects `i_Vs` dependencies and
    /// unverified controlled-current paths without `Vs`/`C-Vs`/`C-V` connectivity.
    StrictIndex1,
}

#[derive(Debug, Clone)]
pub struct ExpandedCircuit {
    pub elements: Vec<Element>,
    pub user_node_count: usize,
    pub total_node_count: usize,
    pub original_elem_count: usize,
    /// Exact set of external node IDs referenced by original unexpanded elements.
    pub user_nodes: BTreeSet<NodeId>,
}

#[derive(Debug, Clone, Default)]
pub struct PrecheckReport {
    pub errors: Vec<TopologyError>,
    pub warnings: Vec<TopologyWarning>,
    pub dc_components: Vec<Vec<NodeId>>,
    pub gmin_shunt_nodes: Vec<NodeId>,
}

impl PrecheckReport {
    pub fn into_result(self) -> Result<Self, MnaError> {
        if let Some(primary) = self.errors.first().cloned() {
            Err(MnaError::Topology {
                primary,
                all_errors: self.errors,
            })
        } else {
            Ok(self)
        }
    }
}

fn alloc_internal_id(used_ids: &mut BTreeSet<String>, base: &str, suffix: &str) -> String {
    let mut cand = format!("__int_{base}_{suffix}");
    let mut counter = 1usize;
    while used_ids.contains(&cand) {
        cand = format!("__int_{base}_{suffix}_{counter}");
        counter += 1;
    }
    used_ids.insert(cand.clone());
    cand
}

/// Expand native capacitor (`esr`, `esl`) and inductor (`dcr`, `c_par`) parasitics
/// into explicit linear sub-elements with freshly allocated internal nodes.
pub fn expand_elements(elements: &[Element]) -> Result<ExpandedCircuit, MnaError> {
    let mut errors = Vec::new();
    let mut max_node = 0usize;
    let mut user_nodes = BTreeSet::new();
    let mut seen_ids: BTreeSet<String> = BTreeSet::new();

    for e in elements {
        let id = e.id();
        if id.trim().is_empty() {
            errors.push(TopologyError {
                code: MnaErrorCode::InvalidParam,
                nodes: Vec::new(),
                branches: Vec::new(),
                detail: "element id must not be empty".to_string(),
            });
        } else if !seen_ids.insert(id.to_string()) {
            errors.push(TopologyError {
                code: MnaErrorCode::InvalidParam,
                nodes: Vec::new(),
                branches: vec![id.to_string()],
                detail: format!("duplicate element id '{id}'"),
            });
        }
        validate_element_params(e, &mut errors);
        for n in element_nodes(e) {
            user_nodes.insert(n);
            if n.0 > max_node {
                max_node = n.0;
            }
        }
    }
    if let Some(primary) = errors.first().cloned() {
        return Err(MnaError::Topology {
            primary,
            all_errors: errors,
        });
    }

    let mut next_node = max_node + 1;
    let mut expanded = Vec::with_capacity(elements.len() + 16);

    for e in elements {
        match e {
            Element::Capacitor {
                id,
                n_pos,
                n_neg,
                capacitance_f,
                esr_ohm,
                esl_h,
                v_init,
            } => {
                let has_esr = *esr_ohm > 0.0;
                let has_esl = *esl_h > 0.0;
                match (has_esr, has_esl) {
                    (true, true) => {
                        let na = NodeId(next_node);
                        next_node += 1;
                        let nb = NodeId(next_node);
                        next_node += 1;
                        let esr_id = alloc_internal_id(&mut seen_ids, id, "esr");
                        let esl_id = alloc_internal_id(&mut seen_ids, id, "esl");
                        expanded.push(Element::Resistor {
                            id: esr_id,
                            n_pos: *n_pos,
                            n_neg: na,
                            resistance_ohm: *esr_ohm,
                        });
                        expanded.push(Element::Inductor {
                            id: esl_id,
                            n_pos: na,
                            n_neg: nb,
                            inductance_h: *esl_h,
                            dcr_ohm: 0.0,
                            c_par_f: 0.0,
                            q_factor: 0.0,
                            i_init: None,
                        });
                        expanded.push(Element::Capacitor {
                            id: id.clone(),
                            n_pos: nb,
                            n_neg: *n_neg,
                            capacitance_f: *capacitance_f,
                            esr_ohm: 0.0,
                            esl_h: 0.0,
                            v_init: *v_init,
                        });
                    }
                    (true, false) => {
                        let na = NodeId(next_node);
                        next_node += 1;
                        let esr_id = alloc_internal_id(&mut seen_ids, id, "esr");
                        expanded.push(Element::Resistor {
                            id: esr_id,
                            n_pos: *n_pos,
                            n_neg: na,
                            resistance_ohm: *esr_ohm,
                        });
                        expanded.push(Element::Capacitor {
                            id: id.clone(),
                            n_pos: na,
                            n_neg: *n_neg,
                            capacitance_f: *capacitance_f,
                            esr_ohm: 0.0,
                            esl_h: 0.0,
                            v_init: *v_init,
                        });
                    }
                    (false, true) => {
                        let na = NodeId(next_node);
                        next_node += 1;
                        let esl_id = alloc_internal_id(&mut seen_ids, id, "esl");
                        expanded.push(Element::Inductor {
                            id: esl_id,
                            n_pos: *n_pos,
                            n_neg: na,
                            inductance_h: *esl_h,
                            dcr_ohm: 0.0,
                            c_par_f: 0.0,
                            q_factor: 0.0,
                            i_init: None,
                        });
                        expanded.push(Element::Capacitor {
                            id: id.clone(),
                            n_pos: na,
                            n_neg: *n_neg,
                            capacitance_f: *capacitance_f,
                            esr_ohm: 0.0,
                            esl_h: 0.0,
                            v_init: *v_init,
                        });
                    }
                    (false, false) => expanded.push(e.clone()),
                }
            }
            Element::Inductor {
                id,
                n_pos,
                n_neg,
                inductance_h,
                dcr_ohm,
                c_par_f,
                q_factor,
                i_init,
            } => {
                if *dcr_ohm > 0.0 {
                    let na = NodeId(next_node);
                    next_node += 1;
                    let dcr_id = alloc_internal_id(&mut seen_ids, id, "dcr");
                    expanded.push(Element::Resistor {
                        id: dcr_id,
                        n_pos: *n_pos,
                        n_neg: na,
                        resistance_ohm: *dcr_ohm,
                    });
                    expanded.push(Element::Inductor {
                        id: id.clone(),
                        n_pos: na,
                        n_neg: *n_neg,
                        inductance_h: *inductance_h,
                        dcr_ohm: 0.0,
                        c_par_f: 0.0,
                        q_factor: *q_factor,
                        i_init: *i_init,
                    });
                } else {
                    expanded.push(Element::Inductor {
                        id: id.clone(),
                        n_pos: *n_pos,
                        n_neg: *n_neg,
                        inductance_h: *inductance_h,
                        dcr_ohm: 0.0,
                        c_par_f: 0.0,
                        q_factor: *q_factor,
                        i_init: *i_init,
                    });
                }
                if *c_par_f > 0.0 {
                    let cpar_id = alloc_internal_id(&mut seen_ids, id, "cpar");
                    expanded.push(Element::Capacitor {
                        id: cpar_id,
                        n_pos: *n_pos,
                        n_neg: *n_neg,
                        capacitance_f: *c_par_f,
                        esr_ohm: 0.0,
                        esl_h: 0.0,
                        v_init: None,
                    });
                }
            }
            _ => expanded.push(e.clone()),
        }
    }

    Ok(ExpandedCircuit {
        elements: expanded,
        user_node_count: max_node,
        total_node_count: next_node - 1,
        original_elem_count: elements.len(),
        user_nodes,
    })
}

fn element_nodes(e: &Element) -> Vec<NodeId> {
    match e {
        Element::Resistor { n_pos, n_neg, .. }
        | Element::Capacitor { n_pos, n_neg, .. }
        | Element::Inductor { n_pos, n_neg, .. }
        | Element::VoltageSource { n_pos, n_neg, .. }
        | Element::CurrentSource { n_pos, n_neg, .. }
        | Element::Cccs { n_pos, n_neg, .. }
        | Element::Ccvs { n_pos, n_neg, .. }
        | Element::IdealWire { n_pos, n_neg, .. } => vec![*n_pos, *n_neg],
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
        } => vec![*n_pos, *n_neg, *ctrl_pos, *ctrl_neg],
        Element::MutualInductance { .. } => Vec::new(),
    }
}

fn validate_waveform(id: &str, wf: &Waveform, errors: &mut Vec<TopologyError>) {
    let ok = match wf {
        Waveform::Dc(v) => v.is_finite(),
        Waveform::Pulse {
            v1,
            v2,
            td,
            tr,
            tf,
            pw,
            per,
        } => {
            v1.is_finite()
                && v2.is_finite()
                && td.is_finite()
                && *td >= 0.0
                && tr.is_finite()
                && *tr >= 0.0
                && tf.is_finite()
                && *tf >= 0.0
                && pw.is_finite()
                && *pw >= 0.0
                && per.is_finite()
                && *per >= 0.0
        }
        Waveform::Sine {
            vo,
            va,
            freq_hz,
            td,
            phase_deg,
        } => {
            vo.is_finite()
                && va.is_finite()
                && freq_hz.is_finite()
                && *freq_hz >= 0.0
                && td.is_finite()
                && *td >= 0.0
                && phase_deg.is_finite()
        }
        Waveform::Pwl(pts) => {
            if pts.is_empty() {
                false
            } else {
                let mut prev_t = f64::NEG_INFINITY;
                let mut valid = true;
                for &(t, v) in pts {
                    if !t.is_finite() || !v.is_finite() || t < prev_t {
                        valid = false;
                        break;
                    }
                    prev_t = t;
                }
                valid
            }
        }
    };
    if !ok {
        errors.push(TopologyError {
            code: MnaErrorCode::InvalidParam,
            nodes: Vec::new(),
            branches: vec![id.to_string()],
            detail: "invalid or non-finite waveform parameter".to_string(),
        });
    }
}

fn validate_element_params(e: &Element, errors: &mut Vec<TopologyError>) {
    let push_invalid = |errors: &mut Vec<TopologyError>, id: &str, msg: &str| {
        errors.push(TopologyError {
            code: MnaErrorCode::InvalidParam,
            nodes: Vec::new(),
            branches: vec![id.to_string()],
            detail: msg.to_string(),
        });
    };

    match e {
        Element::Resistor {
            id,
            resistance_ohm,
            ..
        } => {
            if !(resistance_ohm.is_finite() && *resistance_ohm > 0.0) {
                push_invalid(errors, id, "resistance_ohm must be finite and > 0");
            }
        }
        Element::Capacitor {
            id,
            capacitance_f,
            esr_ohm,
            esl_h,
            v_init,
            ..
        } => {
            if !(capacitance_f.is_finite() && *capacitance_f > 0.0) {
                push_invalid(errors, id, "capacitance_f must be finite and > 0");
            }
            if !(esr_ohm.is_finite() && *esr_ohm >= 0.0) {
                push_invalid(errors, id, "esr_ohm must be finite and >= 0");
            }
            if !(esl_h.is_finite() && *esl_h >= 0.0) {
                push_invalid(errors, id, "esl_h must be finite and >= 0");
            }
            if let Some(vi) = v_init {
                if !vi.is_finite() {
                    push_invalid(errors, id, "v_init must be finite");
                }
            }
        }
        Element::Inductor {
            id,
            inductance_h,
            dcr_ohm,
            c_par_f,
            q_factor,
            i_init,
            ..
        } => {
            if !(inductance_h.is_finite() && *inductance_h > 0.0) {
                push_invalid(errors, id, "inductance_h must be finite and > 0");
            }
            if !(dcr_ohm.is_finite() && *dcr_ohm >= 0.0) {
                push_invalid(errors, id, "dcr_ohm must be finite and >= 0");
            }
            if !(c_par_f.is_finite() && *c_par_f >= 0.0) {
                push_invalid(errors, id, "c_par_f must be finite and >= 0");
            }
            if !(q_factor.is_finite() && *q_factor >= 0.0) {
                push_invalid(errors, id, "q_factor must be finite and >= 0");
            }
            if let Some(ii) = i_init {
                if !ii.is_finite() {
                    push_invalid(errors, id, "i_init must be finite");
                }
            }
        }
        Element::MutualInductance {
            id,
            l1_id,
            l2_id,
            coupling_k,
        } => {
            if l1_id == l2_id || !coupling_k.is_finite() || coupling_k.abs() >= 1.0 {
                errors.push(TopologyError {
                    code: MnaErrorCode::InvalidMutualCoupling,
                    nodes: Vec::new(),
                    branches: vec![id.clone(), l1_id.clone(), l2_id.clone()],
                    detail: "mutual coupling requires distinct inductors and finite |k| < 1"
                        .to_string(),
                });
            }
        }
        Element::VoltageSource {
            id,
            n_pos,
            n_neg,
            dc,
            ac,
            tran,
        } => {
            if !(dc.is_finite() && ac.is_finite()) {
                push_invalid(errors, id, "voltage source dc/ac must be finite");
            }
            validate_waveform(id, tran, errors);
            if n_pos == n_neg {
                errors.push(TopologyError {
                    code: MnaErrorCode::VoltageLoop,
                    nodes: vec![*n_pos],
                    branches: vec![id.clone()],
                    detail: "self-loop voltage source".to_string(),
                });
            }
        }
        Element::CurrentSource {
            id, dc, ac, tran, ..
        } => {
            if !(dc.is_finite() && ac.is_finite()) {
                push_invalid(errors, id, "current source dc/ac must be finite");
            }
            validate_waveform(id, tran, errors);
        }
        Element::Vccs { id, gm_s, .. } => {
            if !gm_s.is_finite() {
                push_invalid(errors, id, "vccs gm_s must be finite");
            }
        }
        Element::Vcvs {
            id,
            n_pos,
            n_neg,
            gain,
            ..
        } => {
            if !gain.is_finite() {
                push_invalid(errors, id, "vcvs gain must be finite");
            }
            if n_pos == n_neg {
                errors.push(TopologyError {
                    code: MnaErrorCode::VoltageLoop,
                    nodes: vec![*n_pos],
                    branches: vec![id.clone()],
                    detail: "self-loop controlled voltage source (controlled_voltage=true)".to_string(),
                });
            }
        }
        Element::Cccs { id, gain, .. } => {
            if !gain.is_finite() {
                push_invalid(errors, id, "cccs gain must be finite");
            }
        }
        Element::Ccvs {
            id,
            n_pos,
            n_neg,
            rm_ohm,
            ..
        } => {
            if !rm_ohm.is_finite() {
                push_invalid(errors, id, "ccvs rm_ohm must be finite");
            }
            if n_pos == n_neg {
                errors.push(TopologyError {
                    code: MnaErrorCode::VoltageLoop,
                    nodes: vec![*n_pos],
                    branches: vec![id.clone()],
                    detail: "self-loop controlled voltage source (controlled_voltage=true)".to_string(),
                });
            }
        }
        Element::IdealWire { id, n_pos, n_neg } => {
            if n_pos == n_neg {
                errors.push(TopologyError {
                    code: MnaErrorCode::VoltageLoop,
                    nodes: vec![*n_pos],
                    branches: vec![id.clone()],
                    detail: "self-loop ideal wire".to_string(),
                });
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EdgeKind {
    R,
    C,
    L,
    Vs,
    Vc,
    Is,
    Ic,
    IdealWire,
}

#[derive(Clone, Debug)]
struct TopoEdge {
    id: String,
    a: usize,
    b: usize,
    kind: EdgeKind,
    source_dc: Option<f64>,
    vcvs_gain: Option<f64>,
    ctrl_nodes: Option<(usize, usize)>,
    ctrl_elem_id: Option<String>,
}

struct Dsu {
    parent: Vec<usize>,
    size: Vec<usize>,
}

impl Dsu {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
            size: vec![1; n],
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        let mut root = x;
        while self.parent[root] != root {
            root = self.parent[root];
        }
        while self.parent[x] != root {
            let next = self.parent[x];
            self.parent[x] = root;
            x = next;
        }
        root
    }

    fn union(&mut self, a: usize, b: usize) -> bool {
        let mut ra = self.find(a);
        let mut rb = self.find(b);
        if ra == rb {
            return false;
        }
        if self.size[ra] < self.size[rb] {
            std::mem::swap(&mut ra, &mut rb);
        }
        self.parent[rb] = ra;
        self.size[ra] += self.size[rb];
        true
    }
}

/// Extract directed cycle witness from spanning forest using iterative BFS.
/// Each returned tuple is `(edge_idx, dir_sign)` along the cycle from `src` to `dst` then back via `closing_edge`.
fn find_forest_path(
    n_nodes: usize,
    forest_adj: &[Vec<(usize, usize, i8)>],
    src: usize,
    dst: usize,
) -> Vec<(usize, i8)> {
    if src == dst {
        return Vec::new();
    }
    let mut visited = vec![false; n_nodes];
    let mut parent_node = vec![usize::MAX; n_nodes];
    let mut parent_edge = vec![(usize::MAX, 0i8); n_nodes];
    let mut q = VecDeque::new();
    visited[src] = true;
    q.push_back(src);

    while let Some(u) = q.pop_front() {
        if u == dst {
            break;
        }
        for &(v, eidx, sign) in &forest_adj[u] {
            if !visited[v] {
                visited[v] = true;
                parent_node[v] = u;
                parent_edge[v] = (eidx, sign);
                q.push_back(v);
            }
        }
    }

    let mut path = Vec::new();
    let mut cur = dst;
    while cur != src && cur != usize::MAX && parent_node[cur] != usize::MAX {
        path.push(parent_edge[cur]);
        cur = parent_node[cur];
    }
    path.reverse();
    path
}

/// Scan an ordered subset of edges for fundamental cycles using DSU + BFS forest witness.
fn scan_cycles(
    n_nodes: usize,
    edges: &[TopoEdge],
    edge_indices: &[usize],
) -> Vec<Vec<(usize, i8)>> {
    let mut dsu = Dsu::new(n_nodes);
    let mut forest: Vec<Vec<(usize, usize, i8)>> = vec![Vec::new(); n_nodes];
    let mut cycles = Vec::new();

    for &idx in edge_indices {
        let e = &edges[idx];
        if e.a == e.b {
            cycles.push(vec![(idx, 1)]);
            continue;
        }
        if dsu.union(e.a, e.b) {
            forest[e.a].push((e.b, idx, 1));
            forest[e.b].push((e.a, idx, -1));
        } else {
            let mut cyc = find_forest_path(n_nodes, &forest, e.a, e.b);
            cyc.push((idx, -1)); // closes b -> a (reverse of a -> b)
            cycles.push(cyc);
        }
    }
    cycles
}

/// Iterative DFS connected components over selected edge indices.
fn connected_components(
    n_nodes: usize,
    active_nodes: &[bool],
    edges: &[TopoEdge],
    allowed_edges: &[usize],
) -> (Vec<usize>, Vec<Vec<usize>>) {
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n_nodes];
    for &idx in allowed_edges {
        let e = &edges[idx];
        adj[e.a].push(e.b);
        adj[e.b].push(e.a);
    }

    let mut comp_id = vec![usize::MAX; n_nodes];
    let mut comps = Vec::new();
    let mut stack = Vec::new();

    for start in 0..n_nodes {
        if !active_nodes[start] || comp_id[start] != usize::MAX {
            continue;
        }
        let cid = comps.len();
        let mut nodes = Vec::new();
        comp_id[start] = cid;
        stack.push(start);
        while let Some(u) = stack.pop() {
            nodes.push(u);
            for &v in &adj[u] {
                if active_nodes[v] && comp_id[v] == usize::MAX {
                    comp_id[v] = cid;
                    stack.push(v);
                }
            }
        }
        nodes.sort_unstable();
        comps.push(nodes);
    }
    (comp_id, comps)
}

/// Verify multi-winding mutual inductance correlation matrices are strictly positive definite via Cholesky
/// and reject duplicate unordered winding pairs `{min(L1,L2), max(L1,L2)}`.
fn check_mutual_coupling_pd(elements: &[Element], errors: &mut Vec<TopologyError>) {
    let mut ind_vals: BTreeMap<&str, f64> = BTreeMap::new();
    for e in elements {
        if let Element::Inductor {
            id, inductance_h, ..
        } = e
        {
            ind_vals.insert(id.as_str(), *inductance_h);
        }
    }

    let mut couplings: Vec<(&str, &str, &str, f64)> = Vec::new();
    let mut seen_pairs: BTreeMap<(&str, &str), &str> = BTreeMap::new();
    for e in elements {
        if let Element::MutualInductance {
            id,
            l1_id,
            l2_id,
            coupling_k,
        } = e
        {
            if !ind_vals.contains_key(l1_id.as_str()) || !ind_vals.contains_key(l2_id.as_str()) {
                errors.push(TopologyError {
                    code: MnaErrorCode::InvalidMutualCoupling,
                    nodes: Vec::new(),
                    branches: vec![id.clone(), l1_id.clone(), l2_id.clone()],
                    detail: "mutual inductance references unknown inductor".to_string(),
                });
                continue;
            }
            let pair = if l1_id <= l2_id {
                (l1_id.as_str(), l2_id.as_str())
            } else {
                (l2_id.as_str(), l1_id.as_str())
            };
            if let Some(&prev_id) = seen_pairs.get(&pair) {
                errors.push(TopologyError {
                    code: MnaErrorCode::InvalidMutualCoupling,
                    nodes: Vec::new(),
                    branches: vec![
                        prev_id.to_string(),
                        id.clone(),
                        l1_id.clone(),
                        l2_id.clone(),
                    ],
                    detail: format!(
                        "duplicate mutual inductance coupling on winding pair ({}, {}): '{}' conflicts with '{}'",
                        pair.0, pair.1, id, prev_id
                    ),
                });
                continue;
            }
            seen_pairs.insert(pair, id.as_str());
            couplings.push((id.as_str(), l1_id.as_str(), l2_id.as_str(), *coupling_k));
        }
    }
    if couplings.is_empty() {
        return;
    }

    let mut ind_list: Vec<&str> = BTreeSet::from_iter(
        couplings
            .iter()
            .flat_map(|(_, a, b, _)| [*a, *b]),
    )
    .into_iter()
    .collect();
    ind_list.sort_unstable();
    let idx_map: BTreeMap<&str, usize> = ind_list
        .iter()
        .enumerate()
        .map(|(i, &s)| (s, i))
        .collect();
    let m = ind_list.len();
    let mut adj = vec![Vec::new(); m];
    for &(cid, a, b, k) in &couplings {
        let ia = idx_map[a];
        let ib = idx_map[b];
        adj[ia].push((ib, cid, k));
        adj[ib].push((ia, cid, k));
    }

    // Check each connected coupling group directly on the dimensionless correlation matrix R
    // (R[i,i] = 1, R[i,j] = k_ij) so tiny inductances like 1e-200 H never underflow L_i * L_j.
    const NEAR_SINGULAR_MARGIN: f64 = 1e-15;
    let mut visited = vec![false; m];
    for start in 0..m {
        if visited[start] {
            continue;
        }
        let mut group = Vec::new();
        let mut stack = vec![start];
        visited[start] = true;
        while let Some(u) = stack.pop() {
            group.push(u);
            for &(v, _, _) in &adj[u] {
                if !visited[v] {
                    visited[v] = true;
                    stack.push(v);
                }
            }
        }
        let g = group.len();
        let mut rmat = vec![0.0f64; g * g];
        let mut local_idx = BTreeMap::new();
        for (li, &gi) in group.iter().enumerate() {
            local_idx.insert(gi, li);
            rmat[li * g + li] = 1.0;
        }
        let mut branch_ids: Vec<String> = group.iter().map(|&gi| ind_list[gi].to_string()).collect();
        for (li, &gi) in group.iter().enumerate() {
            for &(gj, cid, k) in &adj[gi] {
                if let Some(&lj) = local_idx.get(&gj) {
                    if li < lj {
                        rmat[li * g + lj] = k;
                        rmat[lj * g + li] = k;
                        branch_ids.push(cid.to_string());
                    }
                }
            }
        }
        let mut chol = vec![0.0f64; g * g];
        let mut fail_reason: Option<String> = None;
        for i in 0..g {
            for j in 0..=i {
                let mut sum = rmat[i * g + j];
                for p in 0..j {
                    sum = (-chol[i * g + p]).mul_add(chol[j * g + p], sum);
                }
                if i == j {
                    if !sum.is_finite() || sum <= 0.0 {
                        fail_reason = Some(format!(
                            "mutual inductance correlation matrix is not positive definite (Cholesky pivot={sum:.3e} <= 0)"
                        ));
                        break;
                    }
                    if sum <= NEAR_SINGULAR_MARGIN {
                        fail_reason = Some(format!(
                            "mutual inductance correlation matrix is near-singular (Cholesky pivot={sum:.3e} <= margin {NEAR_SINGULAR_MARGIN:.1e})"
                        ));
                        break;
                    }
                    chol[i * g + j] = sum.sqrt();
                } else {
                    chol[i * g + j] = sum / chol[j * g + j];
                }
            }
            if fail_reason.is_some() {
                break;
            }
        }
        if let Some(detail) = fail_reason {
            errors.push(TopologyError {
                code: MnaErrorCode::InvalidMutualCoupling,
                nodes: Vec::new(),
                branches: branch_ids,
                detail,
            });
        }
    }
}

/// Run full T0-T4 pure-`std` topology and Index-2 precheck on an expanded circuit.
pub fn check_topology(
    expanded: &ExpandedCircuit,
    analysis: AnalysisKind,
    gmin_policy: GminPolicy,
    mode: TopologyCheckMode,
) -> PrecheckReport {
    let mut report = PrecheckReport::default();
    let elements = &expanded.elements;

    if let GminPolicy::DcIslandShunt(g) = gmin_policy {
        if !(g.is_finite() && g > 0.0) {
            report.errors.push(TopologyError {
                code: MnaErrorCode::InvalidParam,
                nodes: Vec::new(),
                branches: Vec::new(),
                detail: "DcIslandShunt gmin must be finite and > 0".to_string(),
            });
            return report;
        }
    }

    // T0: Mutual inductance positive-definiteness and element ID registry.
    check_mutual_coupling_pd(elements, &mut report.errors);

    let mut elem_kind_by_id: BTreeMap<&str, EdgeKind> = BTreeMap::new();
    let mut edges: Vec<TopoEdge> = Vec::with_capacity(elements.len());
    let n_nodes = expanded.total_node_count + 1;
    let mut active_nodes = vec![false; n_nodes];
    let mut has_ground_incident = false;

    for e in elements {
        let edge_opt = match e {
            Element::Resistor {
                id, n_pos, n_neg, ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::R,
                source_dc: None,
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: None,
            }),
            Element::Capacitor {
                id, n_pos, n_neg, ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::C,
                source_dc: None,
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: None,
            }),
            Element::Inductor {
                id, n_pos, n_neg, ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::L,
                source_dc: Some(0.0),
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: None,
            }),
            Element::VoltageSource {
                id,
                n_pos,
                n_neg,
                dc,
                ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::Vs,
                source_dc: Some(*dc),
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: None,
            }),
            Element::CurrentSource {
                id,
                n_pos,
                n_neg,
                dc,
                ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::Is,
                source_dc: Some(*dc),
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: None,
            }),
            Element::Vccs {
                id,
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                gm_s,
            } => {
                // Self-controlled non-zero VCCS (same or reversed terminals) stamps identically
                // to an active signed conductance (+/- gm_s) between n_pos and n_neg.
                let is_self_conductance = *gm_s != 0.0
                    && n_pos != n_neg
                    && ((n_pos == ctrl_pos && n_neg == ctrl_neg)
                        || (n_pos == ctrl_neg && n_neg == ctrl_pos));
                Some(TopoEdge {
                    id: id.clone(),
                    a: n_pos.0,
                    b: n_neg.0,
                    kind: if is_self_conductance {
                        EdgeKind::R
                    } else {
                        EdgeKind::Ic
                    },
                    source_dc: None,
                    vcvs_gain: None,
                    ctrl_nodes: Some((ctrl_pos.0, ctrl_neg.0)),
                    ctrl_elem_id: None,
                })
            }
            Element::Vcvs {
                id,
                n_pos,
                n_neg,
                ctrl_pos,
                ctrl_neg,
                gain,
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::Vc,
                source_dc: None,
                vcvs_gain: Some(*gain),
                ctrl_nodes: Some((ctrl_pos.0, ctrl_neg.0)),
                ctrl_elem_id: None,
            }),
            Element::Cccs {
                id,
                n_pos,
                n_neg,
                ctrl_elem_id,
                ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::Ic,
                source_dc: None,
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: Some(ctrl_elem_id.clone()),
            }),
            Element::Ccvs {
                id,
                n_pos,
                n_neg,
                ctrl_elem_id,
                ..
            } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::Vc,
                source_dc: None,
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: Some(ctrl_elem_id.clone()),
            }),
            Element::IdealWire { id, n_pos, n_neg } => Some(TopoEdge {
                id: id.clone(),
                a: n_pos.0,
                b: n_neg.0,
                kind: EdgeKind::IdealWire,
                source_dc: Some(0.0),
                vcvs_gain: None,
                ctrl_nodes: None,
                ctrl_elem_id: None,
            }),
            Element::MutualInductance { .. } => None,
        };
        if let Some(edge) = edge_opt {
            active_nodes[edge.a] = true;
            active_nodes[edge.b] = true;
            if let Some((cp, cn)) = edge.ctrl_nodes {
                active_nodes[cp] = true;
                active_nodes[cn] = true;
            }
            if edge.a == 0 || edge.b == 0 {
                has_ground_incident = true;
            }
            edges.push(edge);
        }
    }

    for edge in &edges {
        elem_kind_by_id.insert(edge.id.as_str(), edge.kind);
    }

    if edges.is_empty() || !has_ground_incident {
        let nodes: Vec<NodeId> = (0..n_nodes)
            .filter(|&i| active_nodes[i])
            .map(NodeId)
            .collect();
        report.errors.push(TopologyError {
            code: MnaErrorCode::NoGround,
            nodes,
            branches: Vec::new(),
            detail: "circuit has no branch incident to ground NodeId(0)".to_string(),
        });
        return report;
    }

    // T1a: Full-graph connectivity (pure disconnected islands with zero incident crossing edges).
    let all_idx: Vec<usize> = (0..edges.len()).collect();
    let (all_comp, all_comps) = connected_components(n_nodes, &active_nodes, &edges, &all_idx);
    let gnd_all_comp = all_comp[0];
    let mut disconnected_nodes = vec![false; n_nodes];
    for (cid, comp) in all_comps.iter().enumerate() {
        if cid == gnd_all_comp {
            continue;
        }
        let mut internal_branches = Vec::new();
        for e in &edges {
            if all_comp[e.a] == cid && all_comp[e.b] == cid {
                internal_branches.push(e.id.clone());
            }
        }
        for &u in comp {
            disconnected_nodes[u] = true;
        }
        report.errors.push(TopologyError {
            code: MnaErrorCode::FloatIsland,
            nodes: comp.iter().copied().map(NodeId).collect(),
            branches: internal_branches,
            detail: "disconnected subnetwork with no path to ground".to_string(),
        });
    }

    // T1b: Pure current-source cutset on G \ I (`2604.20475` Assumption 1.3).
    let non_i_idx: Vec<usize> = (0..edges.len())
        .filter(|&i| !matches!(edges[i].kind, EdgeKind::Is | EdgeKind::Ic))
        .collect();
    let (non_i_comp, non_i_comps) = connected_components(n_nodes, &active_nodes, &edges, &non_i_idx);
    let gnd_non_i = non_i_comp[0];
    let mut i_cutset_nodes = vec![false; n_nodes];
    for (cid, comp) in non_i_comps.iter().enumerate() {
        if cid == gnd_non_i || comp.iter().all(|&u| disconnected_nodes[u]) {
            continue;
        }
        let mut boundary = Vec::new();
        for e in &edges {
            let ca = non_i_comp[e.a] == cid;
            let cb = non_i_comp[e.b] == cid;
            if ca ^ cb {
                boundary.push(e.id.clone());
            }
        }
        if !boundary.is_empty() {
            for &u in comp {
                i_cutset_nodes[u] = true;
            }
            report.errors.push(TopologyError {
                code: MnaErrorCode::CurrentCutset,
                nodes: comp.iter().copied().map(NodeId).collect(),
                branches: boundary,
                detail: "pure current-source cutset violates Assumption 1.3".to_string(),
            });
        }
    }

    // T2: DC-anchoring graph G_dc (R, L, Vs, IdealWire + anchored Vc) for FloatIsland / CapacitorCutset.
    let mut dc_dsu = Dsu::new(n_nodes);
    let mut dc_edges: Vec<usize> = Vec::new();
    for (i, e) in edges.iter().enumerate() {
        if matches!(
            e.kind,
            EdgeKind::R | EdgeKind::L | EdgeKind::Vs | EdgeKind::IdealWire
        ) {
            dc_dsu.union(e.a, e.b);
            dc_edges.push(i);
        }
    }
    // Iteratively include controlled voltage sources whose control references are DC-anchored,
    // and resolve closed-loop VCVS feedback subnetworks via RREF linear rank verification.
    let mut vc_included = vec![false; edges.len()];
    loop {
        let mut changed = false;
        let gnd_root = dc_dsu.find(0);
        for (i, e) in edges.iter().enumerate() {
            if vc_included[i] || e.kind != EdgeKind::Vc {
                continue;
            }
            let ctrl_ok = if let Some((cp, cn)) = e.ctrl_nodes {
                let same_pair = (cp == e.a && cn == e.b) || (cp == e.b && cn == e.a);
                !same_pair && dc_dsu.find(cp) == gnd_root && dc_dsu.find(cn) == gnd_root
            } else if let Some(ref tid) = e.ctrl_elem_id {
                edges.iter().find(|x| &x.id == tid).is_some_and(|t| {
                    dc_dsu.find(t.a) == gnd_root && dc_dsu.find(t.b) == gnd_root
                })
            } else {
                false
            };
            if ctrl_ok {
                vc_included[i] = true;
                dc_dsu.union(e.a, e.b);
                dc_edges.push(i);
                changed = true;
            }
        }
        if !changed {
            // Rank check over remaining unanchored VCVS feedback equations:
            // (u_a - u_b) - A * (u_cp - u_cn) = 0 with u_gnd = 0.
            // A component offset u_k is uniquely DC-determined iff k is a pivot column in RREF
            // with zero entries in every free-variable column (rejects singular v = v!).
            let gnd_r = dc_dsu.find(0);
            let mut root_to_var: BTreeMap<usize, usize> = BTreeMap::new();
            let mut var_to_root: Vec<usize> = Vec::new();
            let mut cand_vc: Vec<usize> = Vec::new();
            for (i, e) in edges.iter().enumerate() {
                if vc_included[i] || e.kind != EdgeKind::Vc {
                    continue;
                }
                if let (Some(_), Some((cp, cn))) = (e.vcvs_gain, e.ctrl_nodes) {
                    cand_vc.push(i);
                    for u in [e.a, e.b, cp, cn] {
                        let ru = dc_dsu.find(u);
                        if ru != gnd_r && !root_to_var.contains_key(&ru) {
                            let idx = var_to_root.len();
                            root_to_var.insert(ru, idx);
                            var_to_root.push(ru);
                        }
                    }
                }
            }
            let m = var_to_root.len();
            if m > 0 && !cand_vc.is_empty() {
                let mut rows: Vec<Vec<f64>> = Vec::with_capacity(cand_vc.len());
                for &i in &cand_vc {
                    let e = &edges[i];
                    let Some(gain) = e.vcvs_gain else { continue };
                    let Some((cp, cn)) = e.ctrl_nodes else { continue };
                    let mut row = vec![0.0f64; m];
                    let ra = dc_dsu.find(e.a);
                    let rb = dc_dsu.find(e.b);
                    let rcp = dc_dsu.find(cp);
                    let rcn = dc_dsu.find(cn);
                    if let Some(&k) = root_to_var.get(&ra) {
                        row[k] += 1.0;
                    }
                    if let Some(&k) = root_to_var.get(&rb) {
                        row[k] -= 1.0;
                    }
                    if let Some(&k) = root_to_var.get(&rcp) {
                        row[k] -= gain;
                    }
                    if let Some(&k) = root_to_var.get(&rcn) {
                        row[k] += gain;
                    }
                    let max_abs = row.iter().fold(0.0f64, |acc, &v| acc.max(v.abs()));
                    if max_abs > 1e-15 {
                        for v in &mut row {
                            *v /= max_abs;
                        }
                        rows.push(row);
                    }
                }
                let r_cnt = rows.len();
                let mut pivot_row = 0usize;
                let mut pivot_cols: Vec<usize> = Vec::new();
                let mut is_pivot_col = vec![false; m];
                for col in 0..m {
                    if pivot_row >= r_cnt {
                        break;
                    }
                    let mut best_r = pivot_row;
                    let mut best_v = rows[pivot_row][col].abs();
                    for r in (pivot_row + 1)..r_cnt {
                        let av = rows[r][col].abs();
                        if av > best_v {
                            best_v = av;
                            best_r = r;
                        }
                    }
                    if best_v <= 1e-12 {
                        continue;
                    }
                    rows.swap(pivot_row, best_r);
                    let piv = rows[pivot_row][col];
                    for c in col..m {
                        rows[pivot_row][c] /= piv;
                    }
                    for r in 0..r_cnt {
                        if r == pivot_row {
                            continue;
                        }
                        let fac = rows[r][col];
                        if fac.abs() > 0.0 {
                            for c in col..m {
                                rows[r][c] -= fac * rows[pivot_row][c];
                            }
                        }
                    }
                    pivot_cols.push(col);
                    is_pivot_col[col] = true;
                    pivot_row += 1;
                }
                let mut newly_anchored = false;
                for (r, &pcol) in pivot_cols.iter().enumerate() {
                    let depends_on_free = (0..m).any(|c| !is_pivot_col[c] && rows[r][c].abs() > 1e-10);
                    if !depends_on_free {
                        dc_dsu.union(0, var_to_root[pcol]);
                        newly_anchored = true;
                    }
                }
                if newly_anchored {
                    let gnd_now = dc_dsu.find(0);
                    for &i in &cand_vc {
                        let e = &edges[i];
                        if let Some((cp, cn)) = e.ctrl_nodes {
                            if dc_dsu.find(e.a) == gnd_now
                                && dc_dsu.find(e.b) == gnd_now
                                && dc_dsu.find(cp) == gnd_now
                                && dc_dsu.find(cn) == gnd_now
                            {
                                vc_included[i] = true;
                                dc_edges.push(i);
                            }
                        }
                    }
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
    }

    let (dc_comp, dc_comps) = connected_components(n_nodes, &active_nodes, &edges, &dc_edges);
    report.dc_components = dc_comps
        .iter()
        .map(|c| c.iter().copied().map(NodeId).collect())
        .collect();
    let gnd_dc = dc_comp[0];

    for (cid, comp) in dc_comps.iter().enumerate() {
        if cid == gnd_dc
            || comp
                .iter()
                .all(|&u| disconnected_nodes[u] || i_cutset_nodes[u])
        {
            continue;
        }
        let mut crossing_c = Vec::new();
        let mut crossing_is = Vec::new();
        let mut crossing_ic = Vec::new();
        let mut crossing_vc = Vec::new();
        let mut net_dc_in = 0.0f64;
        let mut dc_i_scale = 0.0f64;
        for e in &edges {
            let ca = dc_comp[e.a] == cid;
            let cb = dc_comp[e.b] == cid;
            if ca ^ cb {
                match e.kind {
                    EdgeKind::C => crossing_c.push(e.id.clone()),
                    EdgeKind::Is => {
                        crossing_is.push(e.id.clone());
                        if let Some(dc_val) = e.source_dc {
                            // CurrentSource flows from a (n_pos) to b (n_neg):
                            // leaves comp if ca, enters comp if cb.
                            if ca {
                                net_dc_in -= dc_val;
                            } else {
                                net_dc_in += dc_val;
                            }
                            dc_i_scale += dc_val.abs();
                        }
                    }
                    EdgeKind::Ic => crossing_ic.push(e.id.clone()),
                    EdgeKind::Vc => crossing_vc.push(e.id.clone()),
                    _ => {}
                }
            }
        }
        let nodes: Vec<NodeId> = comp.iter().copied().map(NodeId).collect();
        if analysis == AnalysisKind::Dc {
            if !crossing_c.is_empty()
                && crossing_is.is_empty()
                && crossing_ic.is_empty()
                && crossing_vc.is_empty()
            {
                match gmin_policy {
                    GminPolicy::StrictError => {
                        report.errors.push(TopologyError {
                            code: MnaErrorCode::CapacitorCutset,
                            nodes,
                            branches: crossing_c,
                            detail: "pure capacitor cutset (DC-floating island); supply DC path or opt into GminPolicy::DcIslandShunt".to_string(),
                        });
                    }
                    GminPolicy::DcIslandShunt(gmin_s) => {
                        if let Some(&rep) = nodes.first() {
                            report.gmin_shunt_nodes.push(rep);
                        }
                        report.warnings.push(TopologyWarning::DcGminShuntApplied {
                            nodes,
                            gmin_s,
                        });
                    }
                }
            } else if !crossing_is.is_empty() && crossing_ic.is_empty() && crossing_vc.is_empty() {
                // DC graph with all capacitors open-circuited: check KCL net independent current injection.
                let mut witness = crossing_is;
                witness.extend(crossing_c.iter().cloned());
                if net_dc_in.abs() > 1e-12 * dc_i_scale.max(1.0) {
                    report.errors.push(TopologyError {
                        code: MnaErrorCode::CurrentCutset,
                        nodes,
                        branches: witness,
                        detail: format!(
                            "DC mixed C/I cutset has incompatible KCL (net_dc_injection={net_dc_in:.6e} A != 0 with capacitors open-circuited)"
                        ),
                    });
                } else if !crossing_c.is_empty() {
                    match gmin_policy {
                        GminPolicy::StrictError => {
                            report.errors.push(TopologyError {
                                code: MnaErrorCode::CapacitorCutset,
                                nodes,
                                branches: witness,
                                detail: "DC mixed C/I cutset with zero net DC current has underdetermined node potential (capacitors open-circuited)".to_string(),
                            });
                        }
                        GminPolicy::DcIslandShunt(gmin_s) => {
                            if let Some(&rep) = nodes.first() {
                                report.gmin_shunt_nodes.push(rep);
                            }
                            report.warnings.push(TopologyWarning::DcGminShuntApplied {
                                nodes,
                                gmin_s,
                            });
                        }
                    }
                } else {
                    report.errors.push(TopologyError {
                        code: MnaErrorCode::CurrentCutset,
                        nodes,
                        branches: witness,
                        detail: "DC current-source cutset has underdetermined node potential"
                            .to_string(),
                    });
                }
            } else {
                // Unanchored DC island separated by unanchored Vc or Ic (with or without C/Is).
                let mut witness = Vec::new();
                witness.extend(crossing_vc);
                witness.extend(crossing_ic);
                witness.extend(crossing_is);
                witness.extend(crossing_c);
                for e in &edges {
                    if dc_comp[e.a] == cid && dc_comp[e.b] == cid {
                        witness.push(e.id.clone());
                    }
                }
                report.errors.push(TopologyError {
                    code: MnaErrorCode::FloatIsland,
                    nodes,
                    branches: witness,
                    detail: "DC-floating island lacks ground reference".to_string(),
                });
            }
        }
    }

    // T3a: Pure voltage-source loop (`Vs`, `Vc`, `IdealWire`).
    let v_idx: Vec<usize> = (0..edges.len())
        .filter(|&i| matches!(edges[i].kind, EdgeKind::Vs | EdgeKind::Vc | EdgeKind::IdealWire))
        .collect();
    for cyc in scan_cycles(n_nodes, &edges, &v_idx) {
        let has_vc = cyc.iter().any(|&(idx, _)| edges[idx].kind == EdgeKind::Vc);
        let branches: Vec<String> = cyc.iter().map(|&(idx, _)| edges[idx].id.clone()).collect();
        let mut nodes_set = BTreeSet::new();
        for &(idx, _) in &cyc {
            nodes_set.insert(NodeId(edges[idx].a));
            nodes_set.insert(NodeId(edges[idx].b));
        }
        report.errors.push(TopologyError {
            code: MnaErrorCode::VoltageLoop,
            nodes: nodes_set.into_iter().collect(),
            branches,
            detail: if has_vc {
                "voltage-source loop containing controlled voltage source (controlled_voltage=true)"
                    .to_string()
            } else {
                "pure voltage-source loop violates KVL".to_string()
            },
        });
    }

    // T3b: Pure L-V DC short-circuit loop (DC analysis only; inductors with dcr>0 were already split with R).
    if analysis == AnalysisKind::Dc {
        let lv_idx: Vec<usize> = (0..edges.len())
            .filter(|&i| {
                matches!(
                    edges[i].kind,
                    EdgeKind::Vs | EdgeKind::Vc | EdgeKind::L | EdgeKind::IdealWire
                )
            })
            .collect();
        for cyc in scan_cycles(n_nodes, &edges, &lv_idx) {
            let has_l = cyc.iter().any(|&(idx, _)| edges[idx].kind == EdgeKind::L);
            if !has_l {
                continue; // pure V-loop already reported above
            }
            let branches: Vec<String> = cyc.iter().map(|&(idx, _)| edges[idx].id.clone()).collect();
            let mut nodes_set = BTreeSet::new();
            let mut sum_dc = 0.0f64;
            let mut all_known_dc = true;
            for &(idx, sign) in &cyc {
                nodes_set.insert(NodeId(edges[idx].a));
                nodes_set.insert(NodeId(edges[idx].b));
                if let Some(v) = edges[idx].source_dc {
                    sum_dc += (sign as f64) * v;
                } else {
                    all_known_dc = false;
                }
            }
            let detail = if all_known_dc && sum_dc.abs() > 1e-9 {
                format!("inconsistent_source_sum (sum_dc={sum_dc:.6e} V) in L-V DC loop")
            } else {
                "inductor-voltage DC short-circuit loop (indeterminate DC loop current)".to_string()
            };
            report.errors.push(TopologyError {
                code: MnaErrorCode::InductorVoltageDcLoop,
                nodes: nodes_set.into_iter().collect(),
                branches,
                detail,
            });
        }
    }

    // T4a: C-V loop & controlled voltage source in C-V loop (`2604.20475` Asm 3.1 & `2604.06582`).
    // Insert C edges first, then Vs/IdealWire, then Vc so Vc always closes any C-Vc cycle cleanly.
    let mut cv_idx: Vec<usize> = Vec::new();
    for (i, e) in edges.iter().enumerate() {
        if e.kind == EdgeKind::C {
            cv_idx.push(i);
        }
    }
    for (i, e) in edges.iter().enumerate() {
        if matches!(e.kind, EdgeKind::Vs | EdgeKind::IdealWire) {
            cv_idx.push(i);
        }
    }
    for (i, e) in edges.iter().enumerate() {
        if e.kind == EdgeKind::Vc {
            cv_idx.push(i);
        }
    }
    let mut vs_in_cv_loop: BTreeSet<String> = BTreeSet::new();
    for cyc in scan_cycles(n_nodes, &edges, &cv_idx) {
        let has_c = cyc.iter().any(|&(idx, _)| edges[idx].kind == EdgeKind::C);
        let has_vc = cyc.iter().any(|&(idx, _)| edges[idx].kind == EdgeKind::Vc);
        let has_vs = cyc
            .iter()
            .any(|&(idx, _)| matches!(edges[idx].kind, EdgeKind::Vs | EdgeKind::IdealWire));
        if !has_c {
            continue;
        }
        let branches: Vec<String> = cyc.iter().map(|&(idx, _)| edges[idx].id.clone()).collect();
        let mut nodes_set = BTreeSet::new();
        for &(idx, _) in &cyc {
            nodes_set.insert(NodeId(edges[idx].a));
            nodes_set.insert(NodeId(edges[idx].b));
            if matches!(edges[idx].kind, EdgeKind::Vs | EdgeKind::IdealWire) {
                vs_in_cv_loop.insert(edges[idx].id.clone());
            }
        }
        if has_vc {
            report.errors.push(TopologyError {
                code: MnaErrorCode::CtrlVCvLoop,
                nodes: nodes_set.into_iter().collect(),
                branches,
                detail: "controlled voltage source (VCVS/CCVS) lies in a C-V loop (violates Assumption 3.1)".to_string(),
            });
        } else if has_vs {
            report.warnings.push(TopologyWarning::Index2CapVoltageLoop {
                elem_ids: branches.clone(),
            });
            if mode == TopologyCheckMode::StrictIndex1 {
                report.errors.push(TopologyError {
                    code: MnaErrorCode::CapacitorVoltageLoop,
                    nodes: nodes_set.into_iter().collect(),
                    branches,
                    detail: "passive C-V loop induces Index-2 DAE constraint".to_string(),
                });
            }
        }
    }

    // T4b: L-I cutset & controlled current source in L-I cutset (`2604.20475` Asm 3.5 & `2604.06582`).
    let rcv_idx: Vec<usize> = (0..edges.len())
        .filter(|&i| {
            matches!(
                edges[i].kind,
                EdgeKind::R | EdgeKind::C | EdgeKind::Vs | EdgeKind::Vc | EdgeKind::IdealWire
            )
        })
        .collect();
    let (rcv_comp, rcv_comps) = connected_components(n_nodes, &active_nodes, &edges, &rcv_idx);
    let gnd_rcv = rcv_comp[0];
    let mut reported_ic_cutset = BTreeSet::new();

    for (cid, comp) in rcv_comps.iter().enumerate() {
        if cid == gnd_rcv
            || comp
                .iter()
                .all(|&u| disconnected_nodes[u] || i_cutset_nodes[u])
        {
            continue;
        }
        let mut boundary = Vec::new();
        let mut has_l = false;
        let mut has_ic = false;
        for e in &edges {
            let ca = rcv_comp[e.a] == cid;
            let cb = rcv_comp[e.b] == cid;
            if ca ^ cb {
                if e.kind == EdgeKind::L {
                    has_l = true;
                }
                if e.kind == EdgeKind::Ic {
                    has_ic = true;
                    reported_ic_cutset.insert(e.id.clone());
                }
                boundary.push(e.id.clone());
            }
        }
        if boundary.is_empty() {
            continue;
        }
        let nodes: Vec<NodeId> = comp.iter().copied().map(NodeId).collect();
        if has_ic {
            report.errors.push(TopologyError {
                code: MnaErrorCode::CtrlLICutsetIndex2,
                nodes,
                branches: boundary,
                detail: "controlled current source (VCCS/CCCS) lies in L-I cutset (controlled_current_in_cutset=true, violates Ic4 / Index-2)".to_string(),
            });
        } else if has_l {
            report.warnings.push(TopologyWarning::Index2InductorCurrentCutset {
                nodes: nodes.clone(),
                elem_ids: boundary.clone(),
            });
            if mode == TopologyCheckMode::StrictIndex1 {
                report.errors.push(TopologyError {
                    code: MnaErrorCode::CtrlLICutsetIndex2,
                    nodes,
                    branches: boundary,
                    detail: "passive L-I cutset induces Index-2 KCL hidden constraint".to_string(),
                });
            }
        }
    }

    // T4c: Controlled source dependency & path checks (CCCS / CCVS target existence + `i_Vs` / `Ic1..Ic4` paths).
    let mut cv_path_dsu = Dsu::new(n_nodes);
    for e in &edges {
        if matches!(e.kind, EdgeKind::C | EdgeKind::Vs | EdgeKind::Vc | EdgeKind::IdealWire) {
            cv_path_dsu.union(e.a, e.b);
        }
    }

    for e in &edges {
        if let Some(ref target_id) = e.ctrl_elem_id {
            match elem_kind_by_id.get(target_id.as_str()).copied() {
                None => {
                    report.errors.push(TopologyError {
                        code: MnaErrorCode::CtrlDepUnsupported,
                        nodes: vec![NodeId(e.a), NodeId(e.b)],
                        branches: vec![e.id.clone(), target_id.clone()],
                        detail: "controlled source references unknown branch element".to_string(),
                    });
                }
                Some(EdgeKind::R | EdgeKind::C | EdgeKind::Is | EdgeKind::Ic) => {
                    report.errors.push(TopologyError {
                        code: MnaErrorCode::CtrlDepUnsupported,
                        nodes: vec![NodeId(e.a), NodeId(e.b)],
                        branches: vec![e.id.clone(), target_id.clone()],
                        detail: "current-controlled source target must be a branch-current element (V, L, E, H, IdealWire)".to_string(),
                    });
                }
                Some(EdgeKind::Vs | EdgeKind::IdealWire) => {
                    report.warnings.push(TopologyWarning::ControlledSourceSensesVsCurrent {
                        elem_id: e.id.clone(),
                        vs_id: target_id.clone(),
                    });
                    let vs_in_cv = vs_in_cv_loop.contains(target_id);
                    if mode == TopologyCheckMode::StrictIndex1 || vs_in_cv {
                        report.errors.push(TopologyError {
                            code: MnaErrorCode::CtrlDepUnsupported,
                            nodes: vec![NodeId(e.a), NodeId(e.b)],
                            branches: vec![e.id.clone(), target_id.clone()],
                            detail: if vs_in_cv {
                                "controlled source senses voltage-source/ideal-wire current inside C-V loop (implicit derivative / Index-2)".to_string()
                            } else {
                                "controlled source depends on independent voltage-source/ideal-wire current (excluded by Assumption 3)".to_string()
                            },
                        });
                    }
                    if e.kind == EdgeKind::Ic && mode == TopologyCheckMode::StrictIndex1
                        && cv_path_dsu.find(e.a) != cv_path_dsu.find(e.b)
                    {
                        report.errors.push(TopologyError {
                            code: MnaErrorCode::CtrlPathUnsat,
                            nodes: vec![NodeId(e.a), NodeId(e.b)],
                            branches: vec![e.id.clone(), target_id.clone()],
                            detail: "controlled current source lacks Vs/C-Vs/C-V path between terminals".to_string(),
                        });
                    }
                }
                Some(EdgeKind::Vc) => {
                    // `2604.20475`: Ic depending on Vc current requires a C-V path (Ic3) in strict mode.
                    if e.kind == EdgeKind::Ic && mode == TopologyCheckMode::StrictIndex1
                        && cv_path_dsu.find(e.a) != cv_path_dsu.find(e.b)
                    {
                        report.errors.push(TopologyError {
                            code: MnaErrorCode::CtrlPathUnsat,
                            nodes: vec![NodeId(e.a), NodeId(e.b)],
                            branches: vec![e.id.clone(), target_id.clone()],
                            detail: "controlled current source depending on Vc current lacks C-V path".to_string(),
                        });
                    }
                }
                Some(EdgeKind::L) => {}
            }
        }
        // Check isolated controlled current source endpoints across R-C-V components.
        if e.kind == EdgeKind::Ic
            && !reported_ic_cutset.contains(&e.id)
            && !disconnected_nodes[e.a]
            && !disconnected_nodes[e.b]
            && !i_cutset_nodes[e.a]
            && !i_cutset_nodes[e.b]
            && rcv_comp[e.a] != rcv_comp[e.b]
        {
            report.errors.push(TopologyError {
                code: MnaErrorCode::CtrlLICutsetIndex2,
                nodes: vec![NodeId(e.a), NodeId(e.b)],
                branches: vec![e.id.clone()],
                detail: "controlled current source bridges distinct R-C-V components (L-I cutset)".to_string(),
            });
        }
    }

    report
}
