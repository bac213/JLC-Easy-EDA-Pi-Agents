//! Pure safe-Rust (`#![forbid(unsafe_code)]`, 0 external crates) 5-class deterministic SI/PI auditor.
//!
//! Implements the V3 Constitution (Paper 9 §4.5):
//! - Unified 5-state verdict (`Pass`, `Fail`, `Unknown`, `Na`, `Waived`): missing copper/stackup/spec
//!   evidence NEVER impersonates `Pass`.
//! - **R1 (`audit_rc_flow_through`)**: Monotonic arc-length order AND mandatory-node removal BFS to
//!   catch illegal T-branch bypasses around filter/decoupling capacitors.
//! - **R2 (`audit_decoupling_loop`)**: Closed-loop area (`area2` + 3D `A_fan`) with self-intersection
//!   rejection (prevents figure-8 signed-area cancellation hacking) and reference-plane completeness check.
//! - **R3 (`audit_diff_pair`)**: Exact `L+ / L- / ΔL` length matching PLUS order-preserving coupled
//!   parallelism ratio (`2 * Lc / (L+ + L-)`) and longest uncoupled span (catches equal-length uncoupled
//!   or single-side meandered routes).
//! - **R4 (`audit_crystal_guard`)**: Sensitive-zone keepout intrusion + winding-number closed guard-ring
//!   verification (checks ground-net connectivity, simple enclosure `|winding| == 1`, via spacing).
//! - **R5 (`audit_missing_components`)**: Maximum bipartite matching between per-pin demand slots and
//!   installed capacitors/pull-ups (prevents a single distant capacitor from masking multiple IC pins)
//!   plus exact parallel pull-up equivalent resistance `R_eq = 1 / sum(1/R_i)`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::{BoundsNm, PointNm};

/// Unified 5-state physical audit verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Unknown,
    Na,
    Waived,
}

/// Evaluation phase of the audited design.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditPhase {
    Netlist,
    Placement,
    Routed,
}

/// Structured machine-verifiable audit finding.
#[derive(Debug, Clone, PartialEq)]
pub struct AuditFinding {
    pub rule_id: String,
    pub phase: AuditPhase,
    pub status: Verdict,
    pub observed_lo: Option<f64>,
    pub observed_hi: Option<f64>,
    pub limit: Option<f64>,
    pub unit: String,
    pub entity_ids: Vec<String>,
    pub witness: String,
    pub missing: Vec<String>,
}

/// Interval-safe upper-bound verdict (`hi <= max -> Pass`, `lo > max -> Fail`, straddling/missing -> `Unknown`).
#[inline]
pub fn verdict_upper_bound_u128(range: Option<(u128, u128)>, max: u128) -> Verdict {
    match range {
        Some((lo, hi)) if lo <= hi && hi <= max => Verdict::Pass,
        Some((lo, hi)) if lo <= hi && lo > max => Verdict::Fail,
        _ => Verdict::Unknown,
    }
}

/// Interval-safe lower-bound verdict (`lo >= min -> Pass`, `hi < min -> Fail`, straddling/missing -> `Unknown`).
#[inline]
pub fn verdict_lower_bound_f64(range: Option<(f64, f64)>, min: f64) -> Verdict {
    match range {
        Some((lo, hi)) if lo.is_finite() && hi.is_finite() && lo <= hi && lo >= min => Verdict::Pass,
        Some((lo, hi)) if lo.is_finite() && hi.is_finite() && lo <= hi && hi < min => Verdict::Fail,
        _ => Verdict::Unknown,
    }
}

/// Exact twice signed area `|2 * Area|` of a closed 2D polygon in `nm^2` using checked `i128` arithmetic.
/// Returns `None` on `< 3` vertices or arithmetic overflow.
pub fn area2_nm2(poly: &[PointNm]) -> Option<u128> {
    if poly.len() < 3 {
        return None;
    }
    let mut sum: i128 = 0;
    for i in 0..poly.len() {
        let p = poly[i];
        let q = poly[(i + 1) % poly.len()];
        let a = i128::from(p.x_nm).checked_mul(i128::from(q.y_nm))?;
        let b = i128::from(p.y_nm).checked_mul(i128::from(q.x_nm))?;
        let term = a.checked_sub(b)?;
        sum = sum.checked_add(term)?;
    }
    Some(sum.unsigned_abs())
}

#[inline]
fn orient_i128(a: PointNm, b: PointNm, c: PointNm) -> Option<i128> {
    let x1 = i128::from(b.x_nm).checked_sub(i128::from(a.x_nm))?;
    let y1 = i128::from(b.y_nm).checked_sub(i128::from(a.y_nm))?;
    let x2 = i128::from(c.x_nm).checked_sub(i128::from(a.x_nm))?;
    let y2 = i128::from(c.y_nm).checked_sub(i128::from(a.y_nm))?;
    x1.checked_mul(y2)?.checked_sub(y1.checked_mul(x2)?)
}

fn on_segment(a: PointNm, b: PointNm, p: PointNm) -> bool {
    orient_i128(a, b, p) == Some(0)
        && p.x_nm >= a.x_nm.min(b.x_nm)
        && p.x_nm <= a.x_nm.max(b.x_nm)
        && p.y_nm >= a.y_nm.min(b.y_nm)
        && p.y_nm <= a.y_nm.max(b.y_nm)
}

fn segments_intersect_closed(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> bool {
    let (Some(o1), Some(o2), Some(o3), Some(o4)) = (
        orient_i128(a, b, c),
        orient_i128(a, b, d),
        orient_i128(c, d, a),
        orient_i128(c, d, b),
    ) else {
        return true; // Conservative on overflow
    };
    if ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)) {
        return true;
    }
    if o1 == 0 && on_segment(a, b, c) {
        return true;
    }
    if o2 == 0 && on_segment(a, b, d) {
        return true;
    }
    if o3 == 0 && on_segment(c, d, a) {
        return true;
    }
    if o4 == 0 && on_segment(c, d, b) {
        return true;
    }
    false
}

/// Detect whether a closed polygon self-intersects (including non-adjacent edge touches or figure-8 crossings).
pub fn polygon_self_intersects(poly: &[PointNm]) -> bool {
    let n = poly.len();
    if n < 4 {
        return false;
    }
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        for j in (i + 2)..n {
            if i == 0 && j == n - 1 {
                continue; // adjacent closing edges share vertex 0
            }
            let c = poly[j];
            let d = poly[(j + 1) % n];
            if segments_intersect_closed(a, b, c, d) {
                return true;
            }
        }
    }
    false
}

/// Exact integer winding number of a closed polygon around point `p`.
/// Returns `0` if outside; `|w| == 1` for a simple loop enclosing `p`.
pub fn winding_number(p: PointNm, poly: &[PointNm]) -> i32 {
    let n = poly.len();
    if n < 3 {
        return 0;
    }
    let mut wn = 0i32;
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        if a.y_nm <= p.y_nm {
            if b.y_nm > p.y_nm {
                if orient_i128(a, b, p).unwrap_or(0) > 0 {
                    wn += 1;
                }
            }
        } else if b.y_nm <= p.y_nm {
            if orient_i128(a, b, p).unwrap_or(0) < 0 {
                wn -= 1;
            }
        }
    }
    wn
}

/// 3D point in nanometres (z = stackup height in nm).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point3Nm {
    pub x_nm: i64,
    pub y_nm: i64,
    pub z_nm: i64,
}

/// 3D fan-triangulation area proxy `A_fan = 0.5 * sum ||(p_i - Q) x (p_{i+1} - Q)||` in `mm^2`.
/// Matches `area2_nm2 / 2` for simple coplanar convex loops and captures vertical Z-stackup loop area.
pub fn fan_area_3d_mm2(loop_pts: &[Point3Nm]) -> Option<f64> {
    if loop_pts.len() < 3 {
        return None;
    }
    let q = loop_pts[0];
    let mut sum_mm2 = 0.0f64;
    for i in 1..(loop_pts.len() - 1) {
        let a = loop_pts[i];
        let b = loop_pts[i + 1];
        let ux = (a.x_nm - q.x_nm) as f64 * 1e-6;
        let uy = (a.y_nm - q.y_nm) as f64 * 1e-6;
        let uz = (a.z_nm - q.z_nm) as f64 * 1e-6;
        let vx = (b.x_nm - q.x_nm) as f64 * 1e-6;
        let vy = (b.y_nm - q.y_nm) as f64 * 1e-6;
        let vz = (b.z_nm - q.z_nm) as f64 * 1e-6;
        let cx = uy * vz - uz * vy;
        let cy = uz * vx - ux * vz;
        let cz = ux * vy - uy * vx;
        let norm = (cx * cx + cy * cy + cz * cz).sqrt();
        if !norm.is_finite() {
            return None;
        }
        sum_mm2 += 0.5 * norm;
    }
    Some(sum_mm2)
}

#[inline]
fn dist_mm(a: PointNm, b: PointNm) -> f64 {
    let dx = (a.x_nm - b.x_nm) as f64 * 1e-6;
    let dy = (a.y_nm - b.y_nm) as f64 * 1e-6;
    (dx * dx + dy * dy).sqrt()
}

/// Minimum Euclidean distance in mm between two 2D segments `[a, b]` and `[c, d]`.
fn segment_segment_dist_mm(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> f64 {
    if segments_intersect_closed(a, b, c, d) {
        return 0.0;
    }
    let pt_seg = |p: PointNm, s0: PointNm, s1: PointNm| -> f64 {
        let vx = (s1.x_nm - s0.x_nm) as f64 * 1e-6;
        let vy = (s1.y_nm - s0.y_nm) as f64 * 1e-6;
        let wx = (p.x_nm - s0.x_nm) as f64 * 1e-6;
        let wy = (p.y_nm - s0.y_nm) as f64 * 1e-6;
        let l2 = vx * vx + vy * vy;
        if l2 <= 1e-18 {
            return (wx * wx + wy * wy).sqrt();
        }
        let t = ((wx * vx + wy * vy) / l2).clamp(0.0, 1.0);
        let dx = wx - t * vx;
        let dy = wy - t * vy;
        (dx * dx + dy * dy).sqrt()
    };
    pt_seg(a, c, d)
        .min(pt_seg(b, c, d))
        .min(pt_seg(c, a, b))
        .min(pt_seg(d, a, b))
}

// ============================================================================
// R1: RC Flow-Through Monotonicity + Anti-T-Branch Bypass Audit
// ============================================================================

#[derive(Debug, Clone)]
pub struct CopperEdge {
    pub u: usize,
    pub v: usize,
    pub length_nm: i64,
}

#[derive(Debug, Clone)]
pub struct RcFlowThroughSpec {
    pub rule_id: String,
    pub node_names: Vec<String>,
    /// Verified physical copper + directed series-resistor edges (cap-to-GND must NOT short signal!).
    pub edges: Vec<CopperEdge>,
    pub source_node: usize,
    pub sink_node: usize,
    /// Mandatory ordered waypoints along the flow path (e.g. `[R_in, R_out, C_sig_pad]`).
    pub mandatory_order: Vec<usize>,
    pub has_complete_copper: bool,
}

/// R1 auditor: verifies both (a) source->sink connectivity passing all mandatory nodes in order,
/// and (b) removing ANY mandatory capacitor/waypoint node disconnects source from sink (zero bypass!).
pub fn audit_rc_flow_through(spec: &RcFlowThroughSpec) -> AuditFinding {
    let n = spec.node_names.len();
    if !spec.has_complete_copper || n == 0 || spec.source_node >= n || spec.sink_node >= n {
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Unknown,
            observed_lo: None,
            observed_hi: None,
            limit: None,
            unit: "bool".into(),
            entity_ids: spec.node_names.clone(),
            witness: "incomplete copper graph or invalid endpoints".into(),
            missing: vec!["complete_copper_topology".into()],
        };
    }

    let mut adj: Vec<Vec<(usize, i64)>> = vec![vec![]; n];
    for e in &spec.edges {
        if e.u < n && e.v < n && e.length_nm >= 0 {
            adj[e.u].push((e.v, e.length_nm));
            adj[e.v].push((e.u, e.length_nm));
        }
    }

    // BFS helper with optional banned node
    let bfs_path = |start: usize, goal: usize, banned: Option<usize>| -> Option<Vec<usize>> {
        if Some(start) == banned || Some(goal) == banned {
            return None;
        }
        let mut prev: Vec<Option<usize>> = vec![None; n];
        let mut vis = vec![false; n];
        let mut q = VecDeque::new();
        vis[start] = true;
        q.push_back(start);
        while let Some(u) = q.pop_front() {
            if u == goal {
                let mut path = vec![goal];
                let mut cur = goal;
                while let Some(p) = prev[cur] {
                    path.push(p);
                    cur = p;
                }
                path.reverse();
                return Some(path);
            }
            for &(v, _) in &adj[u] {
                if Some(v) == banned || vis[v] {
                    continue;
                }
                vis[v] = true;
                prev[v] = Some(u);
                q.push_back(v);
            }
        }
        None
    };

    // 1. Check basic source->sink connectivity
    let Some(base_path) = bfs_path(spec.source_node, spec.sink_node, None) else {
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Fail,
            observed_lo: Some(0.0),
            observed_hi: Some(0.0),
            limit: Some(1.0),
            unit: "connected".into(),
            entity_ids: spec.node_names.clone(),
            witness: "source and sink are disconnected".into(),
            missing: vec![],
        };
    };

    // 2. Anti-bypass check: removing ANY mandatory node must sever source->sink!
    for &req_node in &spec.mandatory_order {
        if req_node >= n {
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Unknown,
                observed_lo: None,
                observed_hi: None,
                limit: None,
                unit: "bypass".into(),
                entity_ids: spec.node_names.clone(),
                witness: format!("mandatory node index {} out of range", req_node),
                missing: vec!["mandatory_node_mapping".into()],
            };
        }
        if let Some(bypass) = bfs_path(spec.source_node, spec.sink_node, Some(req_node)) {
            let names: Vec<&str> = bypass.iter().map(|&i| spec.node_names[i].as_str()).collect();
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Fail,
                observed_lo: Some(1.0),
                observed_hi: Some(1.0),
                limit: Some(0.0),
                unit: "bypass_paths".into(),
                entity_ids: vec![spec.node_names[req_node].clone()],
                witness: format!(
                    "T-branch/bypass detected skipping mandatory node {}: {}",
                    spec.node_names[req_node],
                    names.join(" -> ")
                ),
                missing: vec![],
            };
        }
    }

    // 3. Monotonic order check along the source->sink path
    let mut last_pos = 0usize;
    for &req_node in &spec.mandatory_order {
        match base_path.iter().position(|&x| x == req_node) {
            Some(pos) if pos >= last_pos => {
                last_pos = pos;
            }
            Some(pos) => {
                return AuditFinding {
                    rule_id: spec.rule_id.clone(),
                    phase: AuditPhase::Routed,
                    status: Verdict::Fail,
                    observed_lo: Some(1.0),
                    observed_hi: Some(1.0),
                    limit: Some(0.0),
                    unit: "inversions".into(),
                    entity_ids: vec![spec.node_names[req_node].clone()],
                    witness: format!(
                        "mandatory node {} visited out of order (pos {} < prev {})",
                        spec.node_names[req_node], pos, last_pos
                    ),
                    missing: vec![],
                };
            }
            None => {
                return AuditFinding {
                    rule_id: spec.rule_id.clone(),
                    phase: AuditPhase::Routed,
                    status: Verdict::Fail,
                    observed_lo: Some(1.0),
                    observed_hi: Some(1.0),
                    limit: Some(0.0),
                    unit: "missing_waypoints".into(),
                    entity_ids: vec![spec.node_names[req_node].clone()],
                    witness: format!("mandatory node {} not on source->sink path", spec.node_names[req_node]),
                    missing: vec![],
                };
            }
        }
    }

    let path_names: Vec<&str> = base_path.iter().map(|&i| spec.node_names[i].as_str()).collect();
    AuditFinding {
        rule_id: spec.rule_id.clone(),
        phase: AuditPhase::Routed,
        status: Verdict::Pass,
        observed_lo: Some(0.0),
        observed_hi: Some(0.0),
        limit: Some(0.0),
        unit: "inversions".into(),
        entity_ids: spec.node_names.clone(),
        witness: format!("verified flow-through path with 0 bypasses: {}", path_names.join(" -> ")),
        missing: vec![],
    }
}

// ============================================================================
// R2: Decoupling Closed-Loop Area Audit
// ============================================================================

#[derive(Debug, Clone)]
pub struct DecouplingLoopSpec {
    pub rule_id: String,
    pub ic_ref: String,
    pub cap_ref: String,
    /// Ordered closed loop vertices in 3D nm (`IC+ -> C+ -> C- -> IC-`).
    pub loop_vertices: Vec<Point3Nm>,
    pub max_loop_area_mm2: f64,
    pub has_reference_plane_geometry: bool,
    pub has_continuous_return_copper: bool,
}

/// R2 auditor: rejects self-intersecting loops, enforces Unknown on missing reference plane data,
/// and evaluates `max(XY projected area, 3D fan area)` against `max_loop_area_mm2`.
pub fn audit_decoupling_loop(spec: &DecouplingLoopSpec) -> AuditFinding {
    let entities = vec![spec.ic_ref.clone(), spec.cap_ref.clone()];
    if !spec.has_reference_plane_geometry || !spec.has_continuous_return_copper || spec.loop_vertices.len() < 3 {
        let mut missing = Vec::new();
        if !spec.has_reference_plane_geometry {
            missing.push("reference_plane_fill_and_slots".into());
        }
        if !spec.has_continuous_return_copper {
            missing.push("continuous_return_copper".into());
        }
        if spec.loop_vertices.len() < 3 {
            missing.push("loop_vertices".into());
        }
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Unknown,
            observed_lo: None,
            observed_hi: None,
            limit: Some(spec.max_loop_area_mm2),
            unit: "mm^2".into(),
            entity_ids: entities,
            witness: "insufficient copper/plane evidence for closed decoupling loop".into(),
            missing,
        };
    }

    let poly2d: Vec<PointNm> = spec
        .loop_vertices
        .iter()
        .map(|p| PointNm { x_nm: p.x_nm, y_nm: p.y_nm })
        .collect();
    if polygon_self_intersects(&poly2d) {
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Fail,
            observed_lo: None,
            observed_hi: None,
            limit: Some(spec.max_loop_area_mm2),
            unit: "mm^2".into(),
            entity_ids: entities,
            witness: "self-intersecting decoupling loop rejected (prevents signed-area cancellation)".into(),
            missing: vec![],
        };
    }

    let (Some(a2_nm2), Some(a_fan_mm2)) = (area2_nm2(&poly2d), fan_area_3d_mm2(&spec.loop_vertices)) else {
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Unknown,
            observed_lo: None,
            observed_hi: None,
            limit: Some(spec.max_loop_area_mm2),
            unit: "mm^2".into(),
            entity_ids: entities,
            witness: "arithmetic overflow computing loop area".into(),
            missing: vec!["bounded_coordinates".into()],
        };
    };

    let xy_area_mm2 = (a2_nm2 as f64) * 0.5e-12;
    let conservative_area_mm2 = xy_area_mm2.max(a_fan_mm2);
    let status = if conservative_area_mm2 <= spec.max_loop_area_mm2 {
        Verdict::Pass
    } else {
        Verdict::Fail
    };

    AuditFinding {
        rule_id: spec.rule_id.clone(),
        phase: AuditPhase::Routed,
        status,
        observed_lo: Some(xy_area_mm2),
        observed_hi: Some(conservative_area_mm2),
        limit: Some(spec.max_loop_area_mm2),
        unit: "mm^2".into(),
        entity_ids: entities,
        witness: format!(
            "xy_area={:.4} mm^2, fan_3d={:.4} mm^2 (limit {:.4} mm^2)",
            xy_area_mm2, a_fan_mm2, spec.max_loop_area_mm2
        ),
        missing: vec![],
    }
}

// ============================================================================
// R3: Differential Pair Length Match & Parallel Coupling Ratio Audit
// ============================================================================

#[derive(Debug, Clone)]
pub struct DiffSegment {
    pub a: PointNm,
    pub b: PointNm,
    pub layer: i32,
    pub width_nm: i64,
    pub ref_plane_id: i32,
}

#[derive(Debug, Clone)]
pub struct DiffVia {
    pub center: PointNm,
    /// Explicit set of physical copper layers connected by this via (never numeric range!).
    pub layers: Vec<i32>,
    pub height_nm: i64,
}

#[derive(Debug, Clone)]
pub struct DiffPairAuditSpec {
    pub rule_id: String,
    pub pair_name: String,
    pub pos_segments: Vec<DiffSegment>,
    pub neg_segments: Vec<DiffSegment>,
    pub pos_via_height_nm: i64,
    pub neg_via_height_nm: i64,
    /// Explicit vias on positive leg (required to certify any cross-layer continuity jump!).
    pub pos_vias: Vec<DiffVia>,
    /// Explicit vias on negative leg (required to certify any cross-layer continuity jump!).
    pub neg_vias: Vec<DiffVia>,
    pub max_skew_mm: f64,
    pub min_edge_gap_mm: f64,
    pub max_edge_gap_mm: f64,
    pub min_parallel_ratio: f64,
    pub cos_angle_min: f64,
    /// Optional ceiling on longest continuous uncoupled span along either leg (mm).
    pub max_uncoupled_span_mm: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct DiffPairAuditResult {
    pub finding: AuditFinding,
    pub len_pos_mm: f64,
    pub len_neg_mm: f64,
    pub delta_len_mm: f64,
    pub coupled_len_mm: f64,
    pub parallel_ratio: f64,
    /// Longest continuous uncoupled arc length across either leg (mm), including uncoupled ends.
    pub max_uncoupled_span_mm: f64,
    /// End-to-end polyline + true cross-layer via continuity check for positive leg.
    pub pos_continuous: bool,
    /// End-to-end polyline + true cross-layer via continuity check for negative leg.
    pub neg_continuous: bool,
    /// True iff every segment carries an explicitly known non-zero reference plane ID.
    pub ref_plane_known: bool,
    /// Production commit gate: requires arithmetic Pass + both legs truly continuous (with real
    /// covering vias on layer jumps) + known reference plane + uncoupled span limit satisfied.
    pub commit_ready: bool,
}

/// Merge contiguous collinear same-attribute segments so artificially splitting one leg
/// into multiple collinear sub-segments cannot break 1-to-1 DP coupling measurement.
fn canonicalize_diff_segments(segs: &[DiffSegment]) -> Vec<DiffSegment> {
    let mut out: Vec<DiffSegment> = Vec::with_capacity(segs.len());
    for s in segs {
        if s.a.x_nm == s.b.x_nm && s.a.y_nm == s.b.y_nm {
            continue;
        }
        if let Some(prev) = out.last_mut() {
            let same_meta = prev.layer == s.layer
                && prev.width_nm == s.width_nm
                && prev.ref_plane_id == s.ref_plane_id
                && prev.b.x_nm == s.a.x_nm
                && prev.b.y_nm == s.a.y_nm;
            if same_meta {
                let dx1 = i128::from(prev.b.x_nm) - i128::from(prev.a.x_nm);
                let dy1 = i128::from(prev.b.y_nm) - i128::from(prev.a.y_nm);
                let dx2 = i128::from(s.b.x_nm) - i128::from(s.a.x_nm);
                let dy2 = i128::from(s.b.y_nm) - i128::from(s.a.y_nm);
                let cross = dx1 * dy2 - dy1 * dx2;
                let dot = dx1 * dx2 + dy1 * dy2;
                if cross == 0 && dot > 0 {
                    prev.b = s.b;
                    continue;
                }
            }
        }
        out.push(s.clone());
    }
    out
}

/// R3 auditor (V3.2): checks true cross-layer via continuity, canonical collinear merging,
/// both-endpoint edge-gap validation on overlapping intervals (eliminating midpoint false passes
/// on slowly diverging traces), order-preserving coupled ratio, and exact `max_uncoupled_span_mm`.
pub fn audit_diff_pair(spec: &DiffPairAuditSpec) -> DiffPairAuditResult {
    if spec.pos_segments.is_empty() || spec.neg_segments.is_empty() {
        return DiffPairAuditResult {
            finding: AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Unknown,
                observed_lo: None,
                observed_hi: None,
                limit: Some(spec.min_parallel_ratio),
                unit: "ratio".into(),
                entity_ids: vec![spec.pair_name.clone()],
                witness: "missing positive or negative differential segments".into(),
                missing: vec!["routed_diff_pair_segments".into()],
            },
            len_pos_mm: 0.0,
            len_neg_mm: 0.0,
            delta_len_mm: 0.0,
            coupled_len_mm: 0.0,
            parallel_ratio: 0.0,
            max_uncoupled_span_mm: 0.0,
            pos_continuous: false,
            neg_continuous: false,
            ref_plane_known: false,
            commit_ready: false,
        };
    }

    let is_truly_continuous = |segs: &[DiffSegment], vias: &[DiffVia]| -> bool {
        segs.windows(2).all(|w| {
            if w[0].b.x_nm != w[1].a.x_nm || w[0].b.y_nm != w[1].a.y_nm {
                return false;
            }
            if w[0].layer == w[1].layer {
                return true;
            }
            // Cross-layer jump MUST have an explicit via at the junction covering BOTH layers!
            vias.iter().any(|v| {
                v.center.x_nm == w[0].b.x_nm
                    && v.center.y_nm == w[0].b.y_nm
                    && v.layers.contains(&w[0].layer)
                    && v.layers.contains(&w[1].layer)
            })
        })
    };
    let pos_continuous = is_truly_continuous(&spec.pos_segments, &spec.pos_vias);
    let neg_continuous = is_truly_continuous(&spec.neg_segments, &spec.neg_vias);
    let ref_plane_known = spec
        .pos_segments
        .iter()
        .chain(spec.neg_segments.iter())
        .all(|s| s.ref_plane_id > 0);

    let pos_canon = canonicalize_diff_segments(&spec.pos_segments);
    let neg_canon = canonicalize_diff_segments(&spec.neg_segments);

    let seg_len = |s: &DiffSegment| dist_mm(s.a, s.b);
    let pos_extra_via: i64 = if spec.pos_via_height_nm > 0 {
        spec.pos_via_height_nm
    } else {
        spec.pos_vias.iter().map(|v| v.height_nm.max(0)).sum()
    };
    let neg_extra_via: i64 = if spec.neg_via_height_nm > 0 {
        spec.neg_via_height_nm
    } else {
        spec.neg_vias.iter().map(|v| v.height_nm.max(0)).sum()
    };
    let len_pos_mm: f64 =
        spec.pos_segments.iter().map(seg_len).sum::<f64>() + (pos_extra_via as f64 * 1e-6);
    let len_neg_mm: f64 =
        spec.neg_segments.iter().map(seg_len).sum::<f64>() + (neg_extra_via as f64 * 1e-6);
    let delta_len_mm = (len_pos_mm - len_neg_mm).abs();

    // Compute conservative coupled overlap returning `(overlap_len_mm, pos_interval, neg_interval)`.
    // Checks edge-to-edge gap at BOTH endpoints of the overlapping interval (not just midpoint!)
    // so slowly diverging traces whose ends leave [min_edge_gap, max_edge_gap] are rejected.
    let coupled_overlap_interval = |sp: &DiffSegment, sn: &DiffSegment| -> Option<(f64, (f64, f64), (f64, f64))> {
        if sp.layer != sn.layer || sp.ref_plane_id != sn.ref_plane_id {
            return None;
        }
        let lp = seg_len(sp);
        let ln = seg_len(sn);
        if lp <= 1e-9 || ln <= 1e-9 {
            return None;
        }
        let ux = ((sp.b.x_nm - sp.a.x_nm) as f64 * 1e-6) / lp;
        let uy = ((sp.b.y_nm - sp.a.y_nm) as f64 * 1e-6) / lp;
        let vx = ((sn.b.x_nm - sn.a.x_nm) as f64 * 1e-6) / ln;
        let vy = ((sn.b.y_nm - sn.a.y_nm) as f64 * 1e-6) / ln;
        let dot = ux * vx + uy * vy;
        if dot < spec.cos_angle_min {
            return None;
        }
        let proj_p = |p: PointNm| -> f64 {
            let dx = (p.x_nm - sp.a.x_nm) as f64 * 1e-6;
            let dy = (p.y_nm - sp.a.y_nm) as f64 * 1e-6;
            dx * ux + dy * uy
        };
        let t0 = proj_p(sn.a);
        let t1 = proj_p(sn.b);
        let lo_p = 0.0f64.max(t0.min(t1));
        let hi_p = lp.min(t0.max(t1));
        let overlap_p = (hi_p - lo_p).max(0.0);
        if overlap_p <= 1e-6 {
            return None;
        }

        // Also project pos overlap endpoints onto neg axis to get exact neg covered interval
        let proj_n = |px: f64, py: f64| -> f64 {
            let dx = px - (sn.a.x_nm as f64 * 1e-6);
            let dy = py - (sn.a.y_nm as f64 * 1e-6);
            dx * vx + dy * vy
        };
        let px_lo = (sp.a.x_nm as f64 * 1e-6) + lo_p * ux;
        let py_lo = (sp.a.y_nm as f64 * 1e-6) + lo_p * uy;
        let px_hi = (sp.a.x_nm as f64 * 1e-6) + hi_p * ux;
        let py_hi = (sp.a.y_nm as f64 * 1e-6) + hi_p * uy;
        let s_lo = proj_n(px_lo, py_lo);
        let s_hi = proj_n(px_hi, py_hi);
        let lo_n = 0.0f64.max(s_lo.min(s_hi));
        let hi_n = ln.min(s_lo.max(s_hi));
        let overlap_n = (hi_n - lo_n).max(0.0);
        if overlap_n <= 1e-6 {
            return None;
        }

        // Check perpendicular edge-to-edge gap at BOTH endpoints AND midpoint of the overlap!
        let nx_a = sn.a.x_nm as f64 * 1e-6;
        let ny_a = sn.a.y_nm as f64 * 1e-6;
        let half_w = 0.5 * ((sp.width_nm + sn.width_nm) as f64 * 1e-6);
        let gap_at = |t: f64| -> f64 {
            let mx = (sp.a.x_nm as f64 * 1e-6) + t * ux;
            let my = (sp.a.y_nm as f64 * 1e-6) + t * uy;
            let perp = ((mx - nx_a) * (-vy) + (my - ny_a) * vx).abs();
            perp - half_w
        };
        let g_lo = gap_at(lo_p);
        let g_mid = gap_at(0.5 * (lo_p + hi_p));
        let g_hi = gap_at(hi_p);
        let min_g = g_lo.min(g_mid).min(g_hi);
        let max_g = g_lo.max(g_mid).max(g_hi);
        if min_g >= spec.min_edge_gap_mm - 1e-6 && max_g <= spec.max_edge_gap_mm + 1e-6 {
            let cov = overlap_p.min(overlap_n).min(lp).min(ln);
            Some((cov, (lo_p, hi_p), (lo_n, hi_n)))
        } else {
            None
        }
    };

    // Order-preserving DP over canonicalized segments with backtracking to extract covered intervals
    let a = pos_canon.len();
    let b = neg_canon.len();
    let mut dp = vec![vec![0.0f64; b + 1]; a + 1];
    let mut choice = vec![vec![0u8; b + 1]; a + 1]; // 1=up, 2=left, 3=diag
    for i in 1..=a {
        for j in 1..=b {
            let up = dp[i - 1][j];
            let left = dp[i][j - 1];
            let mut best = up;
            let mut ch = 1u8;
            if left > best {
                best = left;
                ch = 2;
            }
            if let Some((cov, _, _)) = coupled_overlap_interval(&pos_canon[i - 1], &neg_canon[j - 1]) {
                let diag = dp[i - 1][j - 1] + cov;
                if diag > best + 1e-12 {
                    best = diag;
                    ch = 3;
                }
            }
            dp[i][j] = best;
            choice[i][j] = ch;
        }
    }

    // Backtrack matched pairs to compute exact uncoupled spans along both legs
    let mut pos_cov: Vec<Vec<(f64, f64)>> = vec![vec![]; a];
    let mut neg_cov: Vec<Vec<(f64, f64)>> = vec![vec![]; b];
    let (mut ci, mut cj) = (a, b);
    while ci > 0 && cj > 0 {
        match choice[ci][cj] {
            3 => {
                if let Some((_, ip, ineg)) =
                    coupled_overlap_interval(&pos_canon[ci - 1], &neg_canon[cj - 1])
                {
                    pos_cov[ci - 1].push(ip);
                    neg_cov[cj - 1].push(ineg);
                }
                ci -= 1;
                cj -= 1;
            }
            1 => ci -= 1,
            _ => cj -= 1,
        }
    }

    let max_uncoupled_leg = |segs: &[DiffSegment], covs: &[Vec<(f64, f64)>]| -> f64 {
        let mut max_run = 0.0f64;
        let mut cur_run = 0.0f64;
        for (idx, s) in segs.iter().enumerate() {
            let l = seg_len(s);
            let mut ivs = covs[idx].clone();
            ivs.sort_by(|x, y| x.0.total_cmp(&y.0));
            let mut cursor = 0.0f64;
            for (lo, hi) in ivs {
                let lo = lo.clamp(0.0, l);
                let hi = hi.clamp(lo, l);
                if lo > cursor + 1e-9 {
                    cur_run += lo - cursor;
                    max_run = max_run.max(cur_run);
                }
                if hi > lo + 1e-9 {
                    cur_run = 0.0;
                }
                cursor = cursor.max(hi);
            }
            if l > cursor + 1e-9 {
                cur_run += l - cursor;
                max_run = max_run.max(cur_run);
            }
        }
        max_run
    };

    let max_uncoupled_span_mm =
        max_uncoupled_leg(&pos_canon, &pos_cov).max(max_uncoupled_leg(&neg_canon, &neg_cov));

    let coupled_len_mm = dp[a][b];
    let denom = len_pos_mm + len_neg_mm;
    let parallel_ratio = if denom > 1e-9 { (2.0 * coupled_len_mm) / denom } else { 0.0 };
    let pass_skew = delta_len_mm <= spec.max_skew_mm + 1e-9;
    let pass_coupling = parallel_ratio >= spec.min_parallel_ratio - 1e-9;
    let pass_uncoupled = spec
        .max_uncoupled_span_mm
        .map(|lim| max_uncoupled_span_mm <= lim + 1e-6)
        .unwrap_or(true);
    let status = if !ref_plane_known {
        Verdict::Unknown
    } else if pass_skew && pass_coupling && pass_uncoupled {
        Verdict::Pass
    } else {
        Verdict::Fail
    };
    let commit_ready =
        status == Verdict::Pass && pos_continuous && neg_continuous && ref_plane_known && pass_uncoupled;

    DiffPairAuditResult {
        finding: AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status,
            observed_lo: Some(parallel_ratio),
            observed_hi: Some(delta_len_mm),
            limit: Some(spec.min_parallel_ratio),
            unit: "ratio|mm".into(),
            entity_ids: vec![spec.pair_name.clone()],
            witness: format!(
                "L+={:.3}mm, L-={:.3}mm, ΔL={:.3}mm (max {:.3}), Lc={:.3}mm, parallel={:.3} (min {:.3}), max_uncoupled={:.3}mm, cont=({},{}) ref_ok={}",
                len_pos_mm, len_neg_mm, delta_len_mm, spec.max_skew_mm, coupled_len_mm, parallel_ratio, spec.min_parallel_ratio, max_uncoupled_span_mm, pos_continuous, neg_continuous, ref_plane_known
            ),
            missing: if ref_plane_known {
                vec![]
            } else {
                vec!["reference_plane_id".into()]
            },
        },
        len_pos_mm,
        len_neg_mm,
        delta_len_mm,
        coupled_len_mm,
        parallel_ratio,
        max_uncoupled_span_mm,
        pos_continuous,
        neg_continuous,
        ref_plane_known,
        commit_ready,
    }
}

// ============================================================================
// R4: Crystal Sensitive-Zone Keepout & Winding-Number Guard-Ring Audit
// ============================================================================

#[derive(Debug, Clone)]
pub struct ForeignCopperSegment {
    pub id: String,
    pub net: String,
    pub layer: i32,
    pub a: PointNm,
    pub b: PointNm,
    pub width_nm: i64,
}

#[derive(Debug, Clone)]
pub struct CrystalGuardSpec {
    pub rule_id: String,
    pub crystal_ref: String,
    pub sensitive_layer: i32,
    pub sensitive_points: Vec<PointNm>,
    pub keepout_clearance_mm: f64,
    pub foreign_segments: Vec<ForeignCopperSegment>,
    pub require_closed_guard_ring: bool,
    /// Guard ring closed polygon vertices on `sensitive_layer` (if present).
    pub guard_ring_poly: Vec<PointNm>,
    pub guard_ring_connected_to_gnd: bool,
    pub guard_via_points: Vec<PointNm>,
    pub max_guard_via_spacing_mm: f64,
}

/// R4 auditor: checks foreign copper intrusion into crystal keepout zone and, if required,
/// verifies closed ground-connected guard ring (`|winding| == 1`, simple, valid via stitching).
pub fn audit_crystal_guard(spec: &CrystalGuardSpec) -> AuditFinding {
    if spec.sensitive_points.is_empty() {
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Unknown,
            observed_lo: None,
            observed_hi: None,
            limit: Some(spec.keepout_clearance_mm),
            unit: "mm".into(),
            entity_ids: vec![spec.crystal_ref.clone()],
            witness: "no sensitive points supplied for crystal zone".into(),
            missing: vec!["crystal_sensitive_geometry".into()],
        };
    }

    // 1. Check foreign copper intrusion on sensitive layer
    let mut min_dist_mm = f64::INFINITY;
    let mut intruding_id: Option<String> = None;
    for seg in &spec.foreign_segments {
        if seg.layer != spec.sensitive_layer {
            continue;
        }
        let half_w = seg.width_nm as f64 * 0.5e-6;
        for &sp in &spec.sensitive_points {
            let d = segment_segment_dist_mm(sp, sp, seg.a, seg.b) - half_w;
            if d < min_dist_mm {
                min_dist_mm = d;
                if d < spec.keepout_clearance_mm {
                    intruding_id = Some(format!("{}({})", seg.id, seg.net));
                }
            }
        }
    }
    if let Some(bad) = intruding_id {
        return AuditFinding {
            rule_id: spec.rule_id.clone(),
            phase: AuditPhase::Routed,
            status: Verdict::Fail,
            observed_lo: Some(min_dist_mm),
            observed_hi: Some(min_dist_mm),
            limit: Some(spec.keepout_clearance_mm),
            unit: "mm".into(),
            entity_ids: vec![spec.crystal_ref.clone(), bad.clone()],
            witness: format!(
                "foreign copper {} intrudes crystal keepout: {:.3}mm < {:.3}mm",
                bad, min_dist_mm, spec.keepout_clearance_mm
            ),
            missing: vec![],
        };
    }

    // 2. Closed guard ring verification (if profile mandates it)
    if spec.require_closed_guard_ring {
        if !spec.guard_ring_connected_to_gnd {
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Fail,
                observed_lo: Some(0.0),
                observed_hi: Some(0.0),
                limit: Some(1.0),
                unit: "gnd_connected".into(),
                entity_ids: vec![spec.crystal_ref.clone()],
                witness: "guard ring is floating or not connected to specified ground".into(),
                missing: vec![],
            };
        }
        if spec.guard_ring_poly.len() < 3 || polygon_self_intersects(&spec.guard_ring_poly) {
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Fail,
                observed_lo: Some(0.0),
                observed_hi: Some(0.0),
                limit: Some(1.0),
                unit: "simple_closed_ring".into(),
                entity_ids: vec![spec.crystal_ref.clone()],
                witness: "guard ring missing, open, or self-intersecting".into(),
                missing: vec![],
            };
        }
        for &sp in &spec.sensitive_points {
            if winding_number(sp, &spec.guard_ring_poly).abs() != 1 {
                return AuditFinding {
                    rule_id: spec.rule_id.clone(),
                    phase: AuditPhase::Routed,
                    status: Verdict::Fail,
                    observed_lo: Some(0.0),
                    observed_hi: Some(0.0),
                    limit: Some(1.0),
                    unit: "winding".into(),
                    entity_ids: vec![spec.crystal_ref.clone()],
                    witness: "crystal sensitive point lies outside guard ring enclosure (|winding| != 1)".into(),
                    missing: vec![],
                };
            }
        }
        if spec.guard_via_points.is_empty() {
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Fail,
                observed_lo: Some(0.0),
                observed_hi: Some(0.0),
                limit: Some(1.0),
                unit: "guard_vias".into(),
                entity_ids: vec![spec.crystal_ref.clone()],
                witness: "guard ring has 0 ground stitching vias".into(),
                missing: vec![],
            };
        }
        // V3.2 fix (Wave-3 S4 §3.1): measure TRUE adjacent ground-via pitch along the closed
        // guard-ring perimeter (including wrap-around seam), rejecting off-ring stray vias!
        let m = spec.guard_ring_poly.len();
        let mut edge_start_arc = Vec::with_capacity(m);
        let mut edge_len = Vec::with_capacity(m);
        let mut perimeter = 0.0f64;
        for i in 0..m {
            let a = spec.guard_ring_poly[i];
            let b = spec.guard_ring_poly[(i + 1) % m];
            let l = dist_mm(a, b);
            edge_start_arc.push(perimeter);
            edge_len.push(l);
            perimeter += l;
        }
        let on_ring_tol_mm = 0.5f64.min((spec.max_guard_via_spacing_mm * 0.25).max(0.15));
        let mut arc_positions: Vec<f64> = Vec::new();
        for &vp in &spec.guard_via_points {
            let mut best_dist = f64::INFINITY;
            let mut best_arc = 0.0f64;
            for i in 0..m {
                let l = edge_len[i];
                if l <= 1e-9 {
                    continue;
                }
                let a = spec.guard_ring_poly[i];
                let b = spec.guard_ring_poly[(i + 1) % m];
                let ax = a.x_nm as f64 * 1e-6;
                let ay = a.y_nm as f64 * 1e-6;
                let bx = b.x_nm as f64 * 1e-6;
                let by = b.y_nm as f64 * 1e-6;
                let vx = vp.x_nm as f64 * 1e-6;
                let vy = vp.y_nm as f64 * 1e-6;
                let dx = bx - ax;
                let dy = by - ay;
                let t = (((vx - ax) * dx + (vy - ay) * dy) / (l * l)).clamp(0.0, 1.0);
                let px = ax + t * dx;
                let py = ay + t * dy;
                let d = ((vx - px).powi(2) + (vy - py).powi(2)).sqrt();
                if d < best_dist {
                    best_dist = d;
                    best_arc = edge_start_arc[i] + t * l;
                }
            }
            if best_dist <= on_ring_tol_mm + 1e-6 {
                arc_positions.push(best_arc);
            }
        }
        if arc_positions.is_empty() {
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Fail,
                observed_lo: Some(perimeter),
                observed_hi: Some(perimeter),
                limit: Some(spec.max_guard_via_spacing_mm),
                unit: "mm".into(),
                entity_ids: vec![spec.crystal_ref.clone()],
                witness: "no ground stitching vias lie on the guard ring perimeter".into(),
                missing: vec![],
            };
        }
        arc_positions.sort_by(|x, y| x.total_cmp(y));
        let mut max_via_pitch = if arc_positions.len() == 1 {
            perimeter
        } else {
            let mut max_g = (perimeter - arc_positions[arc_positions.len() - 1]) + arc_positions[0];
            for w in arc_positions.windows(2) {
                let g = w[1] - w[0];
                if g > max_g {
                    max_g = g;
                }
            }
            max_g
        };
        if max_via_pitch < 0.0 {
            max_via_pitch = 0.0;
        }
        if max_via_pitch > spec.max_guard_via_spacing_mm + 1e-6 {
            return AuditFinding {
                rule_id: spec.rule_id.clone(),
                phase: AuditPhase::Routed,
                status: Verdict::Fail,
                observed_lo: Some(max_via_pitch),
                observed_hi: Some(max_via_pitch),
                limit: Some(spec.max_guard_via_spacing_mm),
                unit: "mm".into(),
                entity_ids: vec![spec.crystal_ref.clone()],
                witness: format!(
                    "guard ring adjacent via perimeter pitch {:.3}mm exceeds {:.3}mm",
                    max_via_pitch, spec.max_guard_via_spacing_mm
                ),
                missing: vec![],
            };
        }
    }

    AuditFinding {
        rule_id: spec.rule_id.clone(),
        phase: AuditPhase::Routed,
        status: Verdict::Pass,
        observed_lo: if min_dist_mm.is_finite() { Some(min_dist_mm) } else { None },
        observed_hi: if min_dist_mm.is_finite() { Some(min_dist_mm) } else { None },
        limit: Some(spec.keepout_clearance_mm),
        unit: "mm".into(),
        entity_ids: vec![spec.crystal_ref.clone()],
        witness: "crystal keepout clear and guard ring requirements satisfied".into(),
        missing: vec![],
    }
}

// ============================================================================
// R5: Bipartite Demand-Slot Missing-Component & Parallel Pull-Up Audit
// ============================================================================

#[derive(Debug, Clone)]
pub struct DemandSlot {
    pub slot_id: String,
    pub rail_net: String,
    pub return_net: String,
    pub anchor_pt: PointNm,
    pub min_value: f64,
    pub max_value: f64,
    pub max_distance_mm: f64,
}

#[derive(Debug, Clone)]
pub struct InstalledPassive {
    pub ref_des: String,
    pub net_a: String,
    pub net_b: String,
    pub center: PointNm,
    /// Parsed value in Farads (caps) or Ohms (resistors); `None` means unparsed/missing datasheet value.
    pub value: Option<f64>,
    pub dnp: bool,
    /// Maximum number of slots this single component is allowed to satisfy (default 1 = no double-counting!).
    pub share_capacity: usize,
}

#[derive(Debug, Clone)]
pub struct MissingCompAuditResult {
    pub finding: AuditFinding,
    pub matched_slots: BTreeMap<String, String>,
    pub unsatisfied_slots: Vec<String>,
}

/// R5 auditor: exact bipartite maximum matching between per-pin demand slots and installed passives.
/// Prevents one distant capacitor from falsely covering multiple IC power pins.
pub fn audit_missing_components(
    rule_id: &str,
    slots: &[DemandSlot],
    installed: &[InstalledPassive],
) -> MissingCompAuditResult {
    if slots.is_empty() {
        return MissingCompAuditResult {
            finding: AuditFinding {
                rule_id: rule_id.into(),
                phase: AuditPhase::Placement,
                status: Verdict::Na,
                observed_lo: Some(0.0),
                observed_hi: Some(0.0),
                limit: Some(0.0),
                unit: "slots".into(),
                entity_ids: vec![],
                witness: "no component demand slots declared".into(),
                missing: vec![],
            },
            matched_slots: BTreeMap::new(),
            unsatisfied_slots: vec![],
        };
    }

    // Reject duplicate slot_ids upfront so 1 matched cap can never mask an unmatched duplicate slot!
    let mut seen_slot_ids: BTreeSet<&str> = BTreeSet::new();
    for slot in slots {
        if !seen_slot_ids.insert(slot.slot_id.as_str()) {
            return MissingCompAuditResult {
                finding: AuditFinding {
                    rule_id: rule_id.into(),
                    phase: AuditPhase::Placement,
                    status: Verdict::Fail,
                    observed_lo: Some(0.0),
                    observed_hi: Some(0.0),
                    limit: Some(slots.len() as f64),
                    unit: "slots".into(),
                    entity_ids: vec![slot.slot_id.clone()],
                    witness: format!("duplicate demand slot_id '{}' rejected", slot.slot_id),
                    missing: vec![],
                },
                matched_slots: BTreeMap::new(),
                unsatisfied_slots: slots.iter().map(|s| s.slot_id.clone()).collect(),
            };
        }
    }

    // Expand installed components by exact share_capacity (share_capacity == 0 contributes 0 capacity!)
    let mut rhs_owner: Vec<usize> = Vec::new();
    let mut missing_val_refs: BTreeSet<String> = BTreeSet::new();
    for (ci, comp) in installed.iter().enumerate() {
        if comp.dnp || comp.share_capacity == 0 {
            continue;
        }
        for _ in 0..comp.share_capacity {
            rhs_owner.push(ci);
        }
    }

    // Build TWO adjacency graphs:
    // 1) `adj_known`: strictly verified values in [min_value, max_value]
    // 2) `adj_optimistic`: `adj_known` PLUS unparsed-value (`None`) components matching net & distance
    // Dual Kuhn matching makes Pass / Fail / Unknown 100% invariant to matching order!
    let mut adj_known: Vec<Vec<usize>> = vec![vec![]; slots.len()];
    let mut adj_optimistic: Vec<Vec<usize>> = vec![vec![]; slots.len()];

    for (si, slot) in slots.iter().enumerate() {
        for (ri, &ci) in rhs_owner.iter().enumerate() {
            let comp = &installed[ci];
            let nets_match = (comp.net_a.eq_ignore_ascii_case(&slot.rail_net)
                && comp.net_b.eq_ignore_ascii_case(&slot.return_net))
                || (comp.net_b.eq_ignore_ascii_case(&slot.rail_net)
                    && comp.net_a.eq_ignore_ascii_case(&slot.return_net));
            if !nets_match {
                continue;
            }
            if dist_mm(slot.anchor_pt, comp.center) > slot.max_distance_mm + 1e-6 {
                continue;
            }
            match comp.value {
                Some(v) if v >= slot.min_value && v <= slot.max_value => {
                    adj_known[si].push(ri);
                    adj_optimistic[si].push(ri);
                }
                None => {
                    adj_optimistic[si].push(ri);
                    missing_val_refs.insert(comp.ref_des.clone());
                }
                _ => {}
            }
        }
    }

    // Deterministic Kuhn's augmenting-path bipartite maximum matching
    fn run_kuhn(n_left: usize, n_right: usize, adj: &[Vec<usize>]) -> Vec<Option<usize>> {
        let mut match_r: Vec<Option<usize>> = vec![None; n_right];
        fn dfs(u: usize, adj: &[Vec<usize>], vis: &mut [bool], match_r: &mut [Option<usize>]) -> bool {
            for &v in &adj[u] {
                if vis[v] {
                    continue;
                }
                vis[v] = true;
                if match_r[v].is_none() || dfs(match_r[v].unwrap(), adj, vis, match_r) {
                    match_r[v] = Some(u);
                    return true;
                }
            }
            false
        }
        for si in 0..n_left {
            let mut vis = vec![false; n_right];
            dfs(si, adj, &mut vis, &mut match_r);
        }
        match_r
    }

    let match_known = run_kuhn(slots.len(), rhs_owner.len(), &adj_known);
    let match_opt = run_kuhn(slots.len(), rhs_owner.len(), &adj_optimistic);

    let mut matched_by_idx: Vec<Option<String>> = vec![None; slots.len()];
    let mut matched_slots = BTreeMap::new();
    for (ri, opt_si) in match_known.iter().enumerate() {
        if let Some(si) = opt_si {
            let r = installed[rhs_owner[ri]].ref_des.clone();
            matched_by_idx[*si] = Some(r.clone());
            matched_slots.insert(slots[*si].slot_id.clone(), r);
        }
    }
    let known_count = matched_by_idx.iter().filter(|m| m.is_some()).count();
    let optimistic_count = match_opt.iter().filter(|m| m.is_some()).count();

    let mut unsatisfied_slots = Vec::new();
    for (si, slot) in slots.iter().enumerate() {
        if matched_by_idx[si].is_none() {
            unsatisfied_slots.push(slot.slot_id.clone());
        }
    }

    let status = if known_count == slots.len() {
        Verdict::Pass
    } else if optimistic_count < slots.len() {
        Verdict::Fail
    } else {
        Verdict::Unknown
    };

    let matched_count = known_count as f64;
    let total_count = slots.len() as f64;

    MissingCompAuditResult {
        finding: AuditFinding {
            rule_id: rule_id.into(),
            phase: AuditPhase::Placement,
            status,
            observed_lo: Some(matched_count),
            observed_hi: Some(matched_count),
            limit: Some(total_count),
            unit: "slots".into(),
            entity_ids: if unsatisfied_slots.is_empty() {
                slots.iter().map(|s| s.slot_id.clone()).collect()
            } else {
                unsatisfied_slots.clone()
            },
            witness: format!(
                "matched {}/{} demand slots; unsatisfied={:?}",
                matched_slots.len(),
                slots.len(),
                unsatisfied_slots
            ),
            missing: missing_val_refs.into_iter().collect(),
        },
        matched_slots,
        unsatisfied_slots,
    }
}

/// Compute exact parallel equivalent resistance `R_eq = 1 / sum(1 / R_i)` in Ohms.
/// Returns `None` if empty or any resistance is non-positive / non-finite.
pub fn parallel_resistance_ohm(resistors_ohm: &[f64]) -> Option<f64> {
    if resistors_ohm.is_empty() {
        return None;
    }
    let mut inv_sum = 0.0f64;
    for &r in resistors_ohm {
        if !r.is_finite() || r <= 0.0 {
            return None;
        }
        inv_sum += 1.0 / r;
    }
    if inv_sum <= 0.0 || !inv_sum.is_finite() {
        None
    } else {
        Some(1.0 / inv_sum)
    }
}

// ============================================================================
// R6 — Switching Power Hot-Loop Area, Compact SW Copper & High-Z FB Isolation
//      (Grounded in TI SLYT614 / SLVA773 + Wave-4 Stream 1 §4.2)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchingTopology {
    Buck,
    Boost,
    HBridge,
}

#[derive(Debug, Clone)]
pub struct TraceSeg2D {
    pub id: String,
    pub layer: i32,
    pub a: PointNm,
    pub b: PointNm,
    pub width_nm: i64,
}

#[derive(Debug, Clone)]
pub struct SwitchingHotLoopSpec {
    pub topology: Option<SwitchingTopology>,
    /// Closed 2D polygon of the pulsed high-di/dt commutation loop (Buck: Cin-PVIN-SW-PGND; Boost: SW-VOUT-Cout-PGND).
    pub hot_loop_poly: Option<Vec<PointNm>>,
    pub max_hot_loop_area_mm2: Option<f64>,
    /// SW copper rectangular/bbox regions per layer (`(layer, bounds)`).
    pub sw_copper_rects: Vec<(i32, BoundsNm)>,
    pub max_sw_area_mm2: Option<f64>,
    /// High-impedance FB trace segments to isolate from SW copper.
    pub fb_traces: Vec<TraceSeg2D>,
    pub min_fb_sw_gap_mm: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct SwitchingHotLoopAudit {
    pub finding: AuditFinding,
    pub hot_loop_area_mm2: Option<f64>,
    pub sw_total_area_mm2: f64,
    pub min_fb_sw_gap_mm: Option<f64>,
}

fn segment_rect_dist_mm(a: PointNm, b: PointNm, r: BoundsNm) -> f64 {
    let pt_in = |p: PointNm| {
        p.x_nm >= r.min_x_nm && p.x_nm <= r.max_x_nm && p.y_nm >= r.min_y_nm && p.y_nm <= r.max_y_nm
    };
    if pt_in(a) || pt_in(b) {
        return 0.0;
    }
    let c0 = PointNm { x_nm: r.min_x_nm, y_nm: r.min_y_nm };
    let c1 = PointNm { x_nm: r.max_x_nm, y_nm: r.min_y_nm };
    let c2 = PointNm { x_nm: r.max_x_nm, y_nm: r.max_y_nm };
    let c3 = PointNm { x_nm: r.min_x_nm, y_nm: r.max_y_nm };
    segment_segment_dist_mm(a, b, c0, c1)
        .min(segment_segment_dist_mm(a, b, c1, c2))
        .min(segment_segment_dist_mm(a, b, c2, c3))
        .min(segment_segment_dist_mm(a, b, c3, c0))
}

pub fn audit_switching_hot_loop(rule_id: &str, spec: &SwitchingHotLoopSpec) -> SwitchingHotLoopAudit {
    let mut missing = Vec::new();
    let mut failures = Vec::new();

    if spec.topology.is_none() {
        missing.push("topology(Buck|Boost|HBridge)".into());
    }

    let mut hot_loop_area_mm2 = None;
    match (&spec.hot_loop_poly, spec.max_hot_loop_area_mm2) {
        (Some(poly), Some(max_area)) => {
            if poly.len() < 3 {
                missing.push("hot_loop_poly(>=3 pts)".into());
            } else if polygon_self_intersects(poly) {
                failures.push("hot_loop_poly self-intersects (figure-8 loop invalid)".into());
            } else if let Some(a2) = area2_nm2(poly) {
                let area = (a2 as f64) * 0.5e-12;
                hot_loop_area_mm2 = Some(area);
                if area > max_area {
                    failures.push(format!("hot_loop_area={area:.3}mm2 > limit {max_area:.3}mm2"));
                }
            } else {
                missing.push("hot_loop_area_overflow".into());
            }
        }
        (None, _) => missing.push("hot_loop_poly".into()),
        (_, None) => missing.push("max_hot_loop_area_mm2".into()),
    }

    let mut sw_total_area_mm2 = 0.0f64;
    for (_, r) in &spec.sw_copper_rects {
        let w = (r.max_x_nm - r.min_x_nm).max(0) as f64 * 1e-6;
        let h = (r.max_y_nm - r.min_y_nm).max(0) as f64 * 1e-6;
        sw_total_area_mm2 += w * h;
    }
    if let Some(max_sw) = spec.max_sw_area_mm2 {
        if !spec.sw_copper_rects.is_empty() && sw_total_area_mm2 > max_sw {
            failures.push(format!("sw_area={sw_total_area_mm2:.3}mm2 > limit {max_sw:.3}mm2"));
        }
    }

    let mut min_fb_gap: Option<f64> = None;
    for fb in &spec.fb_traces {
        let half_w_mm = (fb.width_nm.max(0) as f64) * 0.5e-6;
        for (sw_layer, sw_rect) in &spec.sw_copper_rects {
            if *sw_layer != fb.layer {
                continue;
            }
            let edge_gap = (segment_rect_dist_mm(fb.a, fb.b, *sw_rect) - half_w_mm).max(0.0);
            min_fb_gap = Some(match min_fb_gap {
                None => edge_gap,
                Some(prev) => prev.min(edge_gap),
            });
            if let Some(req_gap) = spec.min_fb_sw_gap_mm {
                if edge_gap < req_gap {
                    failures.push(format!(
                        "FB {} copper-edge gap to SW={edge_gap:.3}mm < {req_gap:.3}mm",
                        fb.id
                    ));
                }
            }
        }
    }
    if spec.min_fb_sw_gap_mm.is_some() && (spec.fb_traces.is_empty() || spec.sw_copper_rects.is_empty()) {
        missing.push("fb_traces_or_sw_copper".into());
    }

    let status = if !failures.is_empty() {
        Verdict::Fail
    } else if !missing.is_empty() {
        Verdict::Unknown
    } else {
        Verdict::Pass
    };

    SwitchingHotLoopAudit {
        finding: AuditFinding {
            rule_id: rule_id.into(),
            phase: AuditPhase::Routed,
            status,
            observed_lo: hot_loop_area_mm2.or(min_fb_gap),
            observed_hi: hot_loop_area_mm2.or(min_fb_gap),
            limit: spec.max_hot_loop_area_mm2,
            unit: "mm2".into(),
            entity_ids: spec.fb_traces.iter().map(|t| t.id.clone()).collect(),
            witness: if !failures.is_empty() {
                failures.join("; ")
            } else if !missing.is_empty() {
                format!("missing: {}", missing.join(", "))
            } else {
                format!(
                    "loop={:.3}mm2 sw={:.3}mm2 fb_gap={:?}mm",
                    hot_loop_area_mm2.unwrap_or(0.0),
                    sw_total_area_mm2,
                    min_fb_gap
                )
            },
            missing,
        },
        hot_loop_area_mm2,
        sw_total_area_mm2,
        min_fb_sw_gap_mm: min_fb_gap,
    }
}

// ============================================================================
// R7 — Reference-Plane Split/Void Crossing & Layer-Change Return GND Via Audit
//      (Grounded in TI SPRAAR7J / SCAA082A + Wave-4 Stream 1 §4.3)
// ============================================================================

#[derive(Debug, Clone)]
pub struct SignalViaTransition {
    pub id: String,
    pub center: PointNm,
    pub from_layer: i32,
    pub to_layer: i32,
    pub via_stub_mm: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ReferenceReturnSpec {
    pub signal_traces: Vec<TraceSeg2D>,
    /// Complete outer bounds of the reference plane (if known).
    pub ref_plane_bounds: Option<BoundsNm>,
    /// Void/split-slot rectangles cut out of the reference plane.
    pub ref_plane_voids: Vec<BoundsNm>,
    pub min_void_clearance_mm: f64,
    pub min_plane_edge_mm: f64,
    /// Signal layer-change transitions requiring adjacent return ground vias.
    pub transitions: Vec<SignalViaTransition>,
    /// Known same-net GND return via centers on the board.
    pub gnd_return_vias: Option<Vec<PointNm>>,
    pub max_return_via_dist_mm: f64,
    pub max_via_stub_mm: Option<f64>,
}

pub fn audit_reference_return_path(rule_id: &str, spec: &ReferenceReturnSpec) -> AuditFinding {
    let mut missing = Vec::new();
    let mut failures = Vec::new();

    if spec.signal_traces.is_empty() {
        missing.push("signal_traces".into());
    }
    let Some(plane) = spec.ref_plane_bounds else {
        missing.push("ref_plane_bounds".into());
        return AuditFinding {
            rule_id: rule_id.into(),
            phase: AuditPhase::Routed,
            status: Verdict::Unknown,
            observed_lo: None,
            observed_hi: None,
            limit: Some(spec.min_void_clearance_mm),
            unit: "mm".into(),
            entity_ids: spec.signal_traces.iter().map(|t| t.id.clone()).collect(),
            witness: "missing reference plane geometry".into(),
            missing,
        };
    };

    let mut worst_void_gap = f64::INFINITY;
    for tr in &spec.signal_traces {
        let half_w = (tr.width_nm.max(0) as f64) * 0.5e-6;
        // 1) Check plane outer boundary margin (e.g., SPRAAR7J >= 90 mil)
        let inset_nm = ((spec.min_plane_edge_mm + half_w) * 1e6).round() as i64;
        for pt in [tr.a, tr.b] {
            if pt.x_nm < plane.min_x_nm + inset_nm
                || pt.x_nm > plane.max_x_nm - inset_nm
                || pt.y_nm < plane.min_y_nm + inset_nm
                || pt.y_nm > plane.max_y_nm - inset_nm
            {
                failures.push(format!("trace {} within plane edge < {:.3}mm", tr.id, spec.min_plane_edge_mm));
                break;
            }
        }
        // 2) Check crossing or encroaching any plane split/void
        for (vi, void_rect) in spec.ref_plane_voids.iter().enumerate() {
            let gap = (segment_rect_dist_mm(tr.a, tr.b, *void_rect) - half_w).max(0.0);
            worst_void_gap = worst_void_gap.min(gap);
            if gap < spec.min_void_clearance_mm {
                failures.push(format!(
                    "trace {} crosses/encroaches ref-plane void#{vi} (gap={gap:.3}mm < {:.3}mm)",
                    tr.id, spec.min_void_clearance_mm
                ));
            }
        }
    }

    // 3) Check layer-change transitions for adjacent return GND via & stub length
    if !spec.transitions.is_empty() {
        match &spec.gnd_return_vias {
            None => missing.push("gnd_return_vias".into()),
            Some(gnd_vias) => {
                for tv in &spec.transitions {
                    if let Some(max_stub) = spec.max_via_stub_mm {
                        match tv.via_stub_mm {
                            None => missing.push(format!("via_stub_mm({})", tv.id)),
                            Some(stub) if stub > max_stub => {
                                failures.push(format!(
                                    "via {} stub={stub:.3}mm > limit {max_stub:.3}mm",
                                    tv.id
                                ));
                            }
                            _ => {}
                        }
                    }
                    let nearest = gnd_vias
                        .iter()
                        .map(|&g| dist_mm(tv.center, g))
                        .fold(f64::INFINITY, f64::min);
                    if nearest > spec.max_return_via_dist_mm {
                        failures.push(format!(
                            "via {} nearest GND return via={nearest:.3}mm > {:.3}mm",
                            tv.id, spec.max_return_via_dist_mm
                        ));
                    }
                }
            }
        }
    }

    let status = if !failures.is_empty() {
        Verdict::Fail
    } else if !missing.is_empty() {
        Verdict::Unknown
    } else {
        Verdict::Pass
    };

    AuditFinding {
        rule_id: rule_id.into(),
        phase: AuditPhase::Routed,
        status,
        observed_lo: if worst_void_gap.is_finite() { Some(worst_void_gap) } else { None },
        observed_hi: if worst_void_gap.is_finite() { Some(worst_void_gap) } else { None },
        limit: Some(spec.min_void_clearance_mm),
        unit: "mm".into(),
        entity_ids: spec.signal_traces.iter().map(|t| t.id.clone()).collect(),
        witness: if !failures.is_empty() {
            failures.join("; ")
        } else if !missing.is_empty() {
            format!("missing: {}", missing.join(", "))
        } else {
            format!(
                "traces={} voids={} transitions={} OK",
                spec.signal_traces.len(),
                spec.ref_plane_voids.len(),
                spec.transitions.len()
            )
        },
        missing,
    }
}

// ============================================================================
// R8 — Exposed Thermal Pad (EPAD) Via Array, Coverage Radius & Solid Connection
//      (Grounded in TI SLVA959B Fig. 2-3/2-4/3-1 + Wave-4 Stream 1 §4.4)
// ============================================================================

#[derive(Debug, Clone)]
pub struct ThermalViaCandidate {
    pub id: String,
    pub center: PointNm,
    pub drill_nm: i64,
    /// True iff 360-deg Solid Via connection (false = thermal-relief spokes -> FAIL!).
    pub solid_connected: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ThermalPadAuditSpec {
    pub epad_bounds: BoundsNm,
    pub vias: Vec<ThermalViaCandidate>,
    pub min_in_pad_vias: usize,
    pub min_density_per_mm2: f64,
    /// Max allowed distance from any EPAD corner/grid sample to nearest valid solid in-pad thermal via.
    pub max_coverage_radius_mm: f64,
    pub require_solid_connection: bool,
}

#[derive(Debug, Clone)]
pub struct ThermalPadAuditResult {
    pub finding: AuditFinding,
    pub in_pad_valid_count: usize,
    pub density_per_mm2: f64,
    pub max_corner_dist_mm: Option<f64>,
}

pub fn audit_thermal_pad_vias(rule_id: &str, spec: &ThermalPadAuditSpec) -> ThermalPadAuditResult {
    let ep = spec.epad_bounds;
    let w_mm = (ep.max_x_nm - ep.min_x_nm).max(0) as f64 * 1e-6;
    let h_mm = (ep.max_y_nm - ep.min_y_nm).max(0) as f64 * 1e-6;
    let area_mm2 = w_mm * h_mm;
    if area_mm2 <= 1e-9 {
        return ThermalPadAuditResult {
            finding: AuditFinding {
                rule_id: rule_id.into(),
                phase: AuditPhase::Routed,
                status: Verdict::Unknown,
                observed_lo: None,
                observed_hi: None,
                limit: Some(spec.min_density_per_mm2),
                unit: "vias/mm2".into(),
                entity_ids: vec![],
                witness: "degenerate EPAD bounds".into(),
                missing: vec!["epad_bounds".into()],
            },
            in_pad_valid_count: 0,
            density_per_mm2: 0.0,
            max_corner_dist_mm: None,
        };
    }

    let mut missing = Vec::new();
    let mut failures = Vec::new();
    let mut valid_in_pad: Vec<&ThermalViaCandidate> = Vec::new();

    for v in &spec.vias {
        let inside = v.center.x_nm >= ep.min_x_nm
            && v.center.x_nm <= ep.max_x_nm
            && v.center.y_nm >= ep.min_y_nm
            && v.center.y_nm <= ep.max_y_nm;
        if !inside {
            continue; // Outer stitching vias NEVER count toward in-pad thermal via array!
        }
        if spec.require_solid_connection {
            match v.solid_connected {
                Some(true) => valid_in_pad.push(v),
                Some(false) => {
                    failures.push(format!("in-pad via {} uses thermal-relief spokes (must be Solid Via)", v.id));
                }
                None => {
                    missing.push(format!("solid_connected({})", v.id));
                }
            }
        } else {
            valid_in_pad.push(v);
        }
    }

    let count = valid_in_pad.len();
    let density = (count as f64) / area_mm2;
    if count < spec.min_in_pad_vias {
        failures.push(format!("in-pad valid thermal vias={count} < min {}", spec.min_in_pad_vias));
    }
    if density + 1e-9 < spec.min_density_per_mm2 {
        failures.push(format!("thermal via density={density:.4}/mm2 < {:.4}/mm2", spec.min_density_per_mm2));
    }

    // Check corner & center coverage radius (catches clustered vias that satisfy density but leave corner hot!)
    let sample_pts = [
        PointNm { x_nm: ep.min_x_nm, y_nm: ep.min_y_nm },
        PointNm { x_nm: ep.max_x_nm, y_nm: ep.min_y_nm },
        PointNm { x_nm: ep.min_x_nm, y_nm: ep.max_y_nm },
        PointNm { x_nm: ep.max_x_nm, y_nm: ep.max_y_nm },
        PointNm { x_nm: ep.min_x_nm + (ep.max_x_nm - ep.min_x_nm) / 2, y_nm: ep.min_y_nm + (ep.max_y_nm - ep.min_y_nm) / 2 },
    ];
    let max_corner_dist_mm = if valid_in_pad.is_empty() {
        None
    } else {
        let mut worst = 0.0f64;
        for sp in sample_pts {
            let d = valid_in_pad
                .iter()
                .map(|v| dist_mm(sp, v.center))
                .fold(f64::INFINITY, f64::min);
            worst = worst.max(d);
        }
        if worst > spec.max_coverage_radius_mm + 1e-9 {
            failures.push(format!(
                "EPAD max coverage radius={worst:.3}mm > limit {:.3}mm (clustered vias leave hot corner)",
                spec.max_coverage_radius_mm
            ));
        }
        Some(worst)
    };

    let status = if !failures.is_empty() {
        Verdict::Fail
    } else if !missing.is_empty() {
        Verdict::Unknown
    } else {
        Verdict::Pass
    };

    ThermalPadAuditResult {
        finding: AuditFinding {
            rule_id: rule_id.into(),
            phase: AuditPhase::Routed,
            status,
            observed_lo: Some(density),
            observed_hi: max_corner_dist_mm,
            limit: Some(spec.max_coverage_radius_mm),
            unit: "mm".into(),
            entity_ids: valid_in_pad.iter().map(|v| v.id.clone()).collect(),
            witness: if !failures.is_empty() {
                failures.join("; ")
            } else if !missing.is_empty() {
                format!("missing: {}", missing.join(", "))
            } else {
                format!(
                    "in_pad_vias={count} density={density:.4}/mm2 max_r={:.3}mm",
                    max_corner_dist_mm.unwrap_or(0.0)
                )
            },
            missing,
        },
        in_pad_valid_count: count,
        density_per_mm2: density,
        max_corner_dist_mm,
    }
}

// ============================================================================
// R9 — Differential Local Skew Compensation & Inter-Pair/Clock 5W Crosstalk
//      (Grounded in TI SPRAAR7J Fig. 2-5 / 3-1 / 3-2 + Wave-4 Stream 1 §4.5)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrosstalkPeerKind {
    OtherDiffPair,
    GeneralSignal,
    ClockOrPeriodic,
}

#[derive(Debug, Clone)]
pub struct ForeignNeighborTrace {
    pub id: String,
    pub peer_kind: CrosstalkPeerKind,
    pub seg: TraceSeg2D,
}

#[derive(Debug, Clone)]
pub struct DiffCrosstalkAndSkewSpec {
    pub pair_name: String,
    pub pair_traces: Vec<TraceSeg2D>,
    pub foreign_neighbors: Vec<ForeignNeighborTrace>,
    /// Minimum copper-edge spacing to another differential pair (e.g., 5W).
    pub min_other_pair_edge_mm: f64,
    /// Minimum copper-edge spacing to general signal (e.g., 30 mil = 0.762 mm).
    pub min_general_edge_mm: f64,
    /// Minimum copper-edge spacing to clock/periodic aggressor (e.g., 50 mil = 1.270 mm).
    pub min_clock_edge_mm: f64,
    /// Optional local skew recovery check: distance from mismatch origin to skew exit.
    pub skew_recovery_span_mm: Option<f64>,
    pub max_skew_recovery_span_mm: Option<f64>,
    pub exit_skew_mm: Option<f64>,
    pub max_exit_skew_mm: Option<f64>,
}

pub fn audit_diff_crosstalk_and_local_skew(rule_id: &str, spec: &DiffCrosstalkAndSkewSpec) -> AuditFinding {
    let mut failures = Vec::new();
    let mut missing = Vec::new();

    if spec.pair_traces.is_empty() {
        missing.push("pair_traces".into());
    }

    let mut worst_gap = f64::INFINITY;
    for pt in &spec.pair_traces {
        let wp_half = (pt.width_nm.max(0) as f64) * 0.5e-6;
        for nb in &spec.foreign_neighbors {
            if nb.seg.layer != pt.layer {
                continue;
            }
            let wn_half = (nb.seg.width_nm.max(0) as f64) * 0.5e-6;
            let edge_gap = (segment_segment_dist_mm(pt.a, pt.b, nb.seg.a, nb.seg.b) - wp_half - wn_half).max(0.0);
            worst_gap = worst_gap.min(edge_gap);
            let req = match nb.peer_kind {
                CrosstalkPeerKind::OtherDiffPair => spec.min_other_pair_edge_mm,
                CrosstalkPeerKind::GeneralSignal => spec.min_general_edge_mm,
                CrosstalkPeerKind::ClockOrPeriodic => spec.min_clock_edge_mm,
            };
            if edge_gap + 1e-9 < req {
                failures.push(format!(
                    "{} vs {:?}({}) edge_gap={edge_gap:.3}mm < {req:.3}mm",
                    pt.id, nb.peer_kind, nb.id
                ));
            }
        }
    }

    if let (Some(span), Some(max_span)) = (spec.skew_recovery_span_mm, spec.max_skew_recovery_span_mm) {
        if span > max_span + 1e-9 {
            failures.push(format!(
                "local skew compensated too late: recovery_span={span:.3}mm > {max_span:.3}mm"
            ));
        }
    }
    if let (Some(skew), Some(max_skew)) = (spec.exit_skew_mm, spec.max_exit_skew_mm) {
        if skew.abs() > max_skew + 1e-9 {
            failures.push(format!("exit_skew={:.4}mm > {max_skew:.4}mm", skew.abs()));
        }
    }

    let status = if !failures.is_empty() {
        Verdict::Fail
    } else if !missing.is_empty() {
        Verdict::Unknown
    } else {
        Verdict::Pass
    };

    AuditFinding {
        rule_id: rule_id.into(),
        phase: AuditPhase::Routed,
        status,
        observed_lo: if worst_gap.is_finite() { Some(worst_gap) } else { None },
        observed_hi: spec.skew_recovery_span_mm,
        limit: Some(spec.min_other_pair_edge_mm),
        unit: "mm".into(),
        entity_ids: vec![spec.pair_name.clone()],
        witness: if !failures.is_empty() {
            failures.join("; ")
        } else if !missing.is_empty() {
            format!("missing: {}", missing.join(", "))
        } else {
            format!("pair={} neighbors={} OK", spec.pair_name, spec.foreign_neighbors.len())
        },
        missing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_area2_and_parallel_pullup_match_paper9_fixtures() {
        // Paper 9 §5 golden check 1: coplanar rectangle (0,0)-(2,0)-(2,1)-(0,1) mm -> area2 == 4e12 nm^2 (2 mm^2)
        let rect = vec![
            PointNm { x_nm: 0, y_nm: 0 },
            PointNm { x_nm: 2_000_000, y_nm: 0 },
            PointNm { x_nm: 2_000_000, y_nm: 1_000_000 },
            PointNm { x_nm: 0, y_nm: 1_000_000 },
        ];
        assert_eq!(area2_nm2(&rect), Some(4_000_000_000_000u128));

        // Paper 9 §5 golden check 3: two 4.7 kOhm pull-ups in parallel == 2.35 kOhm
        let req = parallel_resistance_ohm(&[4700.0, 4700.0]).unwrap();
        assert!((req - 2350.0).abs() < 1e-6);
    }

    #[test]
    fn r1_rc_flow_through_passes_daisy_chain_and_catches_t_branch_bypass() {
        // Clean flow-through: SRC(0) -> R1_in(1) -> R1_out(2) -> C1_sig(3) -> IC_pin(4)
        let good = RcFlowThroughSpec {
            rule_id: "R1_CODER".into(),
            node_names: vec!["SRC".into(), "R1.1".into(), "R1.2".into(), "C1.1".into(), "U1.3".into()],
            edges: vec![
                CopperEdge { u: 0, v: 1, length_nm: 1_000_000 },
                CopperEdge { u: 1, v: 2, length_nm: 500_000 },
                CopperEdge { u: 2, v: 3, length_nm: 800_000 },
                CopperEdge { u: 3, v: 4, length_nm: 700_000 },
            ],
            source_node: 0,
            sink_node: 4,
            mandatory_order: vec![1, 2, 3],
            has_complete_copper: true,
        };
        assert_eq!(audit_rc_flow_through(&good).status, Verdict::Pass);

        // Illegal T-branch bypass: R1.2(2) connects directly to U1.3(4), while C1.1(3) hangs on a stub!
        let mut t_branch = good.clone();
        t_branch.edges.push(CopperEdge { u: 2, v: 4, length_nm: 600_000 });
        let f = audit_rc_flow_through(&t_branch);
        assert_eq!(f.status, Verdict::Fail);
        assert!(f.witness.contains("bypass"), "must flag bypass witness: {}", f.witness);

        // Missing copper evidence must return Unknown, NEVER Pass
        let mut missing = good;
        missing.has_complete_copper = false;
        assert_eq!(audit_rc_flow_through(&missing).status, Verdict::Unknown);
    }

    #[test]
    fn r2_decoupling_loop_rejects_figure8_self_intersection_and_missing_plane() {
        let good = DecouplingLoopSpec {
            rule_id: "R2_VDD".into(),
            ic_ref: "U1".into(),
            cap_ref: "C1".into(),
            loop_vertices: vec![
                Point3Nm { x_nm: 0, y_nm: 0, z_nm: 0 },
                Point3Nm { x_nm: 2_000_000, y_nm: 0, z_nm: 0 },
                Point3Nm { x_nm: 2_000_000, y_nm: 1_000_000, z_nm: 0 },
                Point3Nm { x_nm: 0, y_nm: 1_000_000, z_nm: 0 },
            ],
            max_loop_area_mm2: 3.0,
            has_reference_plane_geometry: true,
            has_continuous_return_copper: true,
        };
        let res = audit_decoupling_loop(&good);
        assert_eq!(res.status, Verdict::Pass);
        assert!((res.observed_hi.unwrap() - 2.0).abs() < 1e-6);

        // Figure-8 bow-tie loop has signed area == 0, but MUST be rejected as self-intersecting!
        let mut bowtie = good.clone();
        bowtie.loop_vertices = vec![
            Point3Nm { x_nm: 0, y_nm: 0, z_nm: 0 },
            Point3Nm { x_nm: 2_000_000, y_nm: 2_000_000, z_nm: 0 },
            Point3Nm { x_nm: 2_000_000, y_nm: 0, z_nm: 0 },
            Point3Nm { x_nm: 0, y_nm: 2_000_000, z_nm: 0 },
        ];
        assert_eq!(audit_decoupling_loop(&bowtie).status, Verdict::Fail);

        // Missing reference plane data -> Unknown (never Pass!)
        let mut no_plane = good;
        no_plane.has_reference_plane_geometry = false;
        assert_eq!(audit_decoupling_loop(&no_plane).status, Verdict::Unknown);
    }

    #[test]
    fn r3_diff_pair_golden_60pct_coupling_and_catches_equal_length_uncoupled() {
        // Paper 9 §5 golden check 2: two 10mm equal-length traces, 6mm coupled within edge gap [0.1, 0.3] mm
        let spec = DiffPairAuditSpec {
            rule_id: "R3_USB".into(),
            pair_name: "USB_D".into(),
            pos_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 6_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
                DiffSegment { a: PointNm { x_nm: 6_000_000, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            neg_segments: vec![
                // Coupled 6mm at y=0.4mm -> center gap 0.4mm - 0.2mm width = 0.2mm edge gap (inside [0.1, 0.3])
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 400_000 }, b: PointNm { x_nm: 6_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
                // Uncoupled 4mm split far away at y=3.0mm
                DiffSegment { a: PointNm { x_nm: 6_000_000, y_nm: 3_000_000 }, b: PointNm { x_nm: 10_000_000, y_nm: 3_000_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            pos_via_height_nm: 0,
            neg_via_height_nm: 0,
            pos_vias: vec![],
            neg_vias: vec![],
            max_skew_mm: 0.1,
            min_edge_gap_mm: 0.1,
            max_edge_gap_mm: 0.3,
            min_parallel_ratio: 0.80,
            cos_angle_min: 0.95,
            max_uncoupled_span_mm: None,
        };
        let res = audit_diff_pair(&spec);
        assert!(res.delta_len_mm < 1e-6);
        assert!((res.parallel_ratio - 0.60).abs() < 1e-6, "got ratio {}", res.parallel_ratio);
        assert!((res.max_uncoupled_span_mm - 4.0).abs() < 1e-6);
        // Equal length ΔL=0, yet parallel ratio 0.60 < 0.80 -> MUST Fail!
        assert_eq!(res.finding.status, Verdict::Fail);

        // Relax min_parallel_ratio to 0.60 -> arithmetic Pass, YET disconnected negative leg MUST block commit_ready!
        let mut spec_pass = spec;
        spec_pass.min_parallel_ratio = 0.60;
        let disconn_res = audit_diff_pair(&spec_pass);
        assert_eq!(disconn_res.finding.status, Verdict::Pass);
        assert!(!disconn_res.neg_continuous, "legacy disconnected fixture must flag neg_continuous=false");
        assert!(!disconn_res.commit_ready, "disconnected leg must NEVER be commit_ready!");

        // Continuous 6+4mm fixture (Codex Round 2 §4.3): pos (0,0)->(10,0), neg (0,0.4)->(6,0.4)->(6,4.4)
        let cont = DiffPairAuditSpec {
            rule_id: "R3_CONT".into(),
            pair_name: "USB_CONT".into(),
            pos_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            neg_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 400_000 }, b: PointNm { x_nm: 6_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
                DiffSegment { a: PointNm { x_nm: 6_000_000, y_nm: 400_000 }, b: PointNm { x_nm: 6_000_000, y_nm: 4_400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            pos_via_height_nm: 0,
            neg_via_height_nm: 0,
            pos_vias: vec![],
            neg_vias: vec![],
            max_skew_mm: 0.1,
            min_edge_gap_mm: 0.1,
            max_edge_gap_mm: 0.3,
            min_parallel_ratio: 0.60,
            cos_angle_min: 0.95,
            max_uncoupled_span_mm: Some(5.0),
        };
        let cont_res = audit_diff_pair(&cont);
        assert!(cont_res.delta_len_mm < 1e-6);
        assert!((cont_res.parallel_ratio - 0.60).abs() < 1e-6);
        assert!((cont_res.max_uncoupled_span_mm - 4.0).abs() < 1e-6);
        assert!(cont_res.pos_continuous && cont_res.neg_continuous && cont_res.commit_ready);

        // Tight uncoupled span limit (3.0mm < 4.0mm observed) MUST fail!
        let mut tight_unc = cont.clone();
        tight_unc.max_uncoupled_span_mm = Some(3.0);
        assert_eq!(audit_diff_pair(&tight_unc).finding.status, Verdict::Fail);

        // Missing reference plane (ref_plane_id = 0) -> MUST return Unknown and commit_ready = false!
        let mut no_ref = cont;
        no_ref.neg_segments[0].ref_plane_id = 0;
        let no_ref_res = audit_diff_pair(&no_ref);
        assert_eq!(no_ref_res.finding.status, Verdict::Unknown);
        assert!(!no_ref_res.commit_ready);
    }

    #[test]
    fn r3_v32_counterexamples_layer_jump_collinear_split_and_slow_divergence() {
        // 1) Collinear split (Wave-3 S1 & S4): 1x10mm pos vs 2x5mm neg -> MUST yield 100% coupling, NOT 50%!
        let split = DiffPairAuditSpec {
            rule_id: "R3_SPLIT".into(),
            pair_name: "USB_SPLIT".into(),
            pos_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            neg_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 400_000 }, b: PointNm { x_nm: 5_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
                DiffSegment { a: PointNm { x_nm: 5_000_000, y_nm: 400_000 }, b: PointNm { x_nm: 10_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            pos_via_height_nm: 0,
            neg_via_height_nm: 0,
            pos_vias: vec![],
            neg_vias: vec![],
            max_skew_mm: 0.1,
            min_edge_gap_mm: 0.1,
            max_edge_gap_mm: 0.3,
            min_parallel_ratio: 0.99,
            cos_angle_min: 0.95,
            max_uncoupled_span_mm: Some(0.1),
        };
        let sr = audit_diff_pair(&split);
        assert!((sr.parallel_ratio - 1.0).abs() < 1e-6, "collinear split must preserve 1.0 coupling, got {}", sr.parallel_ratio);
        assert!(sr.commit_ready);

        // 2) Same-XY layer jump WITHOUT explicit covering via -> pos_continuous MUST be false!
        let mut jump = split.clone();
        jump.pos_segments = vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 5_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            DiffSegment { a: PointNm { x_nm: 5_000_000, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 2, width_nm: 200_000, ref_plane_id: 15 },
        ];
        let jr = audit_diff_pair(&jump);
        assert!(!jr.pos_continuous, "cross-layer jump without via MUST fail pos_continuous!");
        assert!(!jr.commit_ready);
        // Adding explicit covering via [1, 2] at (5mm, 0) restores pos_continuous!
        jump.pos_vias.push(DiffVia { center: PointNm { x_nm: 5_000_000, y_nm: 0 }, layers: vec![1, 2], height_nm: 0 });
        assert!(audit_diff_pair(&jump).pos_continuous);

        // 3) Slowly diverging line: midpoint edge gap is 0.20mm (valid), yet ends are 0.05mm and 0.35mm (invalid)!
        let diverge = DiffPairAuditSpec {
            rule_id: "R3_DIV".into(),
            pair_name: "USB_DIV".into(),
            pos_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            neg_segments: vec![
                DiffSegment { a: PointNm { x_nm: 0, y_nm: 250_000 }, b: PointNm { x_nm: 10_000_000, y_nm: 550_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            ],
            pos_via_height_nm: 0,
            neg_via_height_nm: 0,
            pos_vias: vec![],
            neg_vias: vec![],
            max_skew_mm: 0.5,
            min_edge_gap_mm: 0.1,
            max_edge_gap_mm: 0.3,
            min_parallel_ratio: 0.5,
            cos_angle_min: 0.95,
            max_uncoupled_span_mm: None,
        };
        let dr = audit_diff_pair(&diverge);
        assert_eq!(dr.coupled_len_mm, 0.0, "slowly diverging pair exceeding edge gap at endpoints must NOT score coupled!");
        assert_eq!(dr.finding.status, Verdict::Fail);
    }

    #[test]
    fn r4_crystal_guard_verifies_winding_enclosure_and_true_adjacent_perimeter_via_pitch() {
        let ring = vec![
            PointNm { x_nm: 0, y_nm: 0 },
            PointNm { x_nm: 4_000_000, y_nm: 0 },
            PointNm { x_nm: 4_000_000, y_nm: 4_000_000 },
            PointNm { x_nm: 0, y_nm: 4_000_000 },
        ];
        // V3.2 fix (Wave-3 S4 §3.1): 4 corner vias on a 4x4mm ring have adjacent perimeter pitch 4.0mm > 2.0mm -> MUST Fail!
        let corners_only = CrystalGuardSpec {
            rule_id: "R4_XTAL".into(),
            crystal_ref: "Y1".into(),
            sensitive_layer: 1,
            sensitive_points: vec![PointNm { x_nm: 2_000_000, y_nm: 2_000_000 }],
            keepout_clearance_mm: 0.5,
            foreign_segments: vec![],
            require_closed_guard_ring: true,
            guard_ring_poly: ring.clone(),
            guard_ring_connected_to_gnd: true,
            guard_via_points: ring.clone(),
            max_guard_via_spacing_mm: 2.0,
        };
        assert_eq!(
            audit_crystal_guard(&corners_only).status,
            Verdict::Fail,
            "4 corner vias on 4x4mm ring have 4mm perimeter pitch > 2mm limit and MUST fail!"
        );

        // Adding midpoint vias (8 vias spaced every 2.0mm around 16mm perimeter) -> Pass!
        let mut good = corners_only;
        good.guard_via_points = vec![
            PointNm { x_nm: 0, y_nm: 0 },
            PointNm { x_nm: 2_000_000, y_nm: 0 },
            PointNm { x_nm: 4_000_000, y_nm: 0 },
            PointNm { x_nm: 4_000_000, y_nm: 2_000_000 },
            PointNm { x_nm: 4_000_000, y_nm: 4_000_000 },
            PointNm { x_nm: 2_000_000, y_nm: 4_000_000 },
            PointNm { x_nm: 0, y_nm: 4_000_000 },
            PointNm { x_nm: 0, y_nm: 2_000_000 },
        ];
        assert_eq!(audit_crystal_guard(&good).status, Verdict::Pass);

        // Floating guard ring -> Fail
        let mut floating = good.clone();
        floating.guard_ring_connected_to_gnd = false;
        assert_eq!(audit_crystal_guard(&floating).status, Verdict::Fail);

        // Sensitive point outside ring -> Fail
        let mut outside = good;
        outside.sensitive_points = vec![PointNm { x_nm: 6_000_000, y_nm: 2_000_000 }];
        assert_eq!(audit_crystal_guard(&outside).status, Verdict::Fail);
    }

    #[test]
    fn r5_bipartite_slot_matching_prevents_single_cap_covering_two_ic_pins() {
        let slots = vec![
            DemandSlot {
                slot_id: "U1.VDD1".into(),
                rail_net: "3V3".into(),
                return_net: "GND".into(),
                anchor_pt: PointNm { x_nm: 0, y_nm: 0 },
                min_value: 50e-9,
                max_value: 200e-9,
                max_distance_mm: 3.0,
            },
            DemandSlot {
                slot_id: "U1.VDD2".into(),
                rail_net: "3V3".into(),
                return_net: "GND".into(),
                anchor_pt: PointNm { x_nm: 1_000_000, y_nm: 0 },
                min_value: 50e-9,
                max_value: 200e-9,
                max_distance_mm: 3.0,
            },
        ];
        // Only ONE 100nF capacitor installed within reach of both pins -> MUST Fail (1/2 matched)!
        let one_cap = vec![InstalledPassive {
            ref_des: "C1".into(),
            net_a: "3V3".into(),
            net_b: "GND".into(),
            center: PointNm { x_nm: 500_000, y_nm: 0 },
            value: Some(100e-9),
            dnp: false,
            share_capacity: 1,
        }];
        let res1 = audit_missing_components("R5_DECAP", &slots, &one_cap);
        assert_eq!(res1.finding.status, Verdict::Fail);
        assert_eq!(res1.matched_slots.len(), 1);
        assert_eq!(res1.unsatisfied_slots.len(), 1);

        // Add second 100nF capacitor -> Pass (2/2 matched)!
        let mut two_caps = one_cap;
        two_caps.push(InstalledPassive {
            ref_des: "C2".into(),
            net_a: "GND".into(),
            net_b: "3V3".into(),
            center: PointNm { x_nm: 1_500_000, y_nm: 0 },
            value: Some(100e-9),
            dnp: false,
            share_capacity: 1,
        });
        let res2 = audit_missing_components("R5_DECAP", &slots, &two_caps);
        assert_eq!(res2.finding.status, Verdict::Pass);
        assert_eq!(res2.matched_slots.len(), 2);

        // Unparsed value on the only cap -> Unknown (never silently Pass!)
        let unparsed = vec![
            InstalledPassive {
                ref_des: "C1".into(),
                net_a: "3V3".into(),
                net_b: "GND".into(),
                center: PointNm { x_nm: 0, y_nm: 0 },
                value: None,
                dnp: false,
                share_capacity: 1,
            },
        ];
        let res_unk = audit_missing_components("R5_DECAP", &slots[..1], &unparsed);
        assert_eq!(res_unk.finding.status, Verdict::Unknown);

        // V3.2 Wave-3 S4 R5 counterexamples:
        // (1) share_capacity == 0 must NEVER be silently promoted to 1
        let cap0 = vec![InstalledPassive {
            ref_des: "C0".into(),
            net_a: "3V3".into(),
            net_b: "GND".into(),
            center: PointNm { x_nm: 0, y_nm: 0 },
            value: Some(100e-9),
            dnp: false,
            share_capacity: 0,
        }];
        assert_eq!(audit_missing_components("R5_CAP0", &slots[..1], &cap0).finding.status, Verdict::Fail);

        // (2) Duplicate slot_id must Fail immediately instead of hiding 1/2 unmatched
        let dup_slots = vec![slots[0].clone(), slots[0].clone()];
        let one_ok = vec![InstalledPassive {
            ref_des: "C1".into(),
            net_a: "3V3".into(),
            net_b: "GND".into(),
            center: PointNm { x_nm: 0, y_nm: 0 },
            value: Some(100e-9),
            dnp: false,
            share_capacity: 1,
        }];
        assert_eq!(audit_missing_components("R5_DUP", &dup_slots, &one_ok).finding.status, Verdict::Fail);

        // (3) Order-independent dual Kuhn: known cap can serve A or B, unknown cap can ONLY serve A.
        // Regardless of whether Kuhn matches known cap to A first, optimistic match covers BOTH -> MUST be Unknown (never order-dependent Fail)!
        let slots_ab = vec![
            DemandSlot {
                slot_id: "A".into(),
                rail_net: "3V3".into(),
                return_net: "GND".into(),
                anchor_pt: PointNm { x_nm: 0, y_nm: 0 },
                min_value: 50e-9,
                max_value: 200e-9,
                max_distance_mm: 2.0,
            },
            DemandSlot {
                slot_id: "B".into(),
                rail_net: "3V3".into(),
                return_net: "GND".into(),
                anchor_pt: PointNm { x_nm: 3_000_000, y_nm: 0 },
                min_value: 50e-9,
                max_value: 200e-9,
                max_distance_mm: 2.0,
            },
        ];
        let mixed_caps = vec![
            InstalledPassive {
                ref_des: "C_KNOWN".into(),
                net_a: "3V3".into(),
                net_b: "GND".into(),
                center: PointNm { x_nm: 1_500_000, y_nm: 0 }, // reaches BOTH A and B (1.5mm <= 2.0mm)
                value: Some(100e-9),
                dnp: false,
                share_capacity: 1,
            },
            InstalledPassive {
                ref_des: "C_UNK".into(),
                net_a: "3V3".into(),
                net_b: "GND".into(),
                center: PointNm { x_nm: 0, y_nm: 0 }, // reaches ONLY A (3.0mm > 2.0mm to B)
                value: None,
                dnp: false,
                share_capacity: 1,
            },
        ];
        assert_eq!(
            audit_missing_components("R5_ORDER", &slots_ab, &mixed_caps).finding.status,
            Verdict::Unknown,
            "dual Kuhn must return Unknown regardless of known-cap matching order!"
        );
    }

    #[test]
    fn r6_r7_r8_r9_ti_engineering_auditors_catch_wave4_s1_counterexamples() {
        // R6: Buck hot-loop + SW compactness + FB/SW gap
        let r6_ok = audit_switching_hot_loop(
            "R6_BUCK",
            &SwitchingHotLoopSpec {
                topology: Some(SwitchingTopology::Buck),
                hot_loop_poly: Some(vec![
                    PointNm { x_nm: 0, y_nm: 0 },
                    PointNm { x_nm: 3_000_000, y_nm: 0 },
                    PointNm { x_nm: 3_000_000, y_nm: 2_000_000 },
                    PointNm { x_nm: 0, y_nm: 2_000_000 },
                ]),
                max_hot_loop_area_mm2: Some(10.0),
                sw_copper_rects: vec![(
                    1,
                    BoundsNm { min_x_nm: 1_000_000, min_y_nm: 0, max_x_nm: 3_000_000, max_y_nm: 2_000_000 },
                )],
                max_sw_area_mm2: Some(6.0),
                fb_traces: vec![TraceSeg2D {
                    id: "FB1".into(),
                    layer: 1,
                    a: PointNm { x_nm: 5_000_000, y_nm: 0 },
                    b: PointNm { x_nm: 5_000_000, y_nm: 2_000_000 },
                    width_nm: 200_000,
                }],
                min_fb_sw_gap_mm: Some(1.0),
            },
        );
        assert_eq!(r6_ok.finding.status, Verdict::Pass);

        // R6 fail: FB runs 0.3mm from SW copper (< 1.0mm)
        let r6_bad = audit_switching_hot_loop(
            "R6_FB_CLOSE",
            &SwitchingHotLoopSpec {
                topology: Some(SwitchingTopology::Boost),
                hot_loop_poly: Some(vec![
                    PointNm { x_nm: 0, y_nm: 0 },
                    PointNm { x_nm: 2_000_000, y_nm: 0 },
                    PointNm { x_nm: 2_000_000, y_nm: 2_000_000 },
                    PointNm { x_nm: 0, y_nm: 2_000_000 },
                ]),
                max_hot_loop_area_mm2: Some(10.0),
                sw_copper_rects: vec![(
                    1,
                    BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 2_000_000, max_y_nm: 2_000_000 },
                )],
                max_sw_area_mm2: Some(6.0),
                fb_traces: vec![TraceSeg2D {
                    id: "FB_BAD".into(),
                    layer: 1,
                    a: PointNm { x_nm: 2_400_000, y_nm: 0 },
                    b: PointNm { x_nm: 2_400_000, y_nm: 2_000_000 },
                    width_nm: 200_000,
                }],
                min_fb_sw_gap_mm: Some(1.0),
            },
        );
        assert_eq!(r6_bad.finding.status, Verdict::Fail);

        // R7: Catches trace crossing reference-plane split slot AND missing return GND via!
        let r7_split = audit_reference_return_path(
            "R7_SPLIT",
            &ReferenceReturnSpec {
                signal_traces: vec![TraceSeg2D {
                    id: "USB_DP".into(),
                    layer: 1,
                    a: PointNm { x_nm: 2_000_000, y_nm: 5_000_000 },
                    b: PointNm { x_nm: 12_000_000, y_nm: 5_000_000 },
                    width_nm: 150_000,
                }],
                ref_plane_bounds: Some(BoundsNm {
                    min_x_nm: 0,
                    min_y_nm: 0,
                    max_x_nm: 20_000_000,
                    max_y_nm: 10_000_000,
                }),
                ref_plane_voids: vec![BoundsNm {
                    min_x_nm: 6_500_000,
                    min_y_nm: 2_000_000,
                    max_x_nm: 7_500_000,
                    max_y_nm: 8_000_000,
                }],
                min_void_clearance_mm: 0.25,
                min_plane_edge_mm: 1.0,
                transitions: vec![SignalViaTransition {
                    id: "V_USB".into(),
                    center: PointNm { x_nm: 12_000_000, y_nm: 5_000_000 },
                    from_layer: 1,
                    to_layer: 4,
                    via_stub_mm: Some(0.1),
                }],
                gnd_return_vias: Some(vec![PointNm { x_nm: 12_500_000, y_nm: 5_000_000 }]),
                max_return_via_dist_mm: 5.08,
                max_via_stub_mm: Some(0.381),
            },
        );
        assert_eq!(r7_split.status, Verdict::Fail);
        assert!(r7_split.witness.contains("void#0"));

        // R8: Exact Wave-4 S1 pad_array + solid_or_spoke counterexamples!
        // 4x4 mm EPAD with 4 well-spread solid vias at (1,1),(3,1),(1,3),(3,3) -> Pass (r_max = sqrt(2) = 1.414mm <= 2.0mm)
        let epad = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 4_000_000, max_y_nm: 4_000_000 };
        let good_vias = vec![
            ThermalViaCandidate { id: "V1".into(), center: PointNm { x_nm: 1_000_000, y_nm: 1_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
            ThermalViaCandidate { id: "V2".into(), center: PointNm { x_nm: 3_000_000, y_nm: 1_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
            ThermalViaCandidate { id: "V3".into(), center: PointNm { x_nm: 1_000_000, y_nm: 3_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
            ThermalViaCandidate { id: "V4".into(), center: PointNm { x_nm: 3_000_000, y_nm: 3_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
        ];
        let r8_pass = audit_thermal_pad_vias(
            "R8_OK",
            &ThermalPadAuditSpec {
                epad_bounds: epad,
                vias: good_vias.clone(),
                min_in_pad_vias: 4,
                min_density_per_mm2: 0.25,
                max_coverage_radius_mm: 2.0,
                require_solid_connection: true,
            },
        );
        assert_eq!(r8_pass.finding.status, Verdict::Pass);
        assert_eq!(r8_pass.in_pad_valid_count, 4);

        // Move V4 from (3,3) to (2,1): density still 4/16=0.25, but corner (4,4) is sqrt(10)=3.16mm > 2.0mm -> FAIL!
        let mut clustered = good_vias.clone();
        clustered[3].center = PointNm { x_nm: 2_000_000, y_nm: 1_000_000 };
        let r8_cluster = audit_thermal_pad_vias(
            "R8_CLUSTER",
            &ThermalPadAuditSpec {
                epad_bounds: epad,
                vias: clustered,
                min_in_pad_vias: 4,
                min_density_per_mm2: 0.25,
                max_coverage_radius_mm: 2.0,
                require_solid_connection: true,
            },
        );
        assert_eq!(r8_cluster.finding.status, Verdict::Fail);

        // Thermal-relief spokes on 1 via -> FAIL!
        let mut spoke = good_vias;
        spoke[0].solid_connected = Some(false);
        let r8_spoke = audit_thermal_pad_vias(
            "R8_SPOKE",
            &ThermalPadAuditSpec {
                epad_bounds: epad,
                vias: spoke,
                min_in_pad_vias: 4,
                min_density_per_mm2: 0.25,
                max_coverage_radius_mm: 2.0,
                require_solid_connection: true,
            },
        );
        assert_eq!(r8_spoke.finding.status, Verdict::Fail);

        // R9: Catches clock trace closer than 50 mil (1.27mm) AND far-end delayed skew compensation!
        let r9_bad = audit_diff_crosstalk_and_local_skew(
            "R9_CLK",
            &DiffCrosstalkAndSkewSpec {
                pair_name: "USB2".into(),
                pair_traces: vec![TraceSeg2D {
                    id: "USB_DP".into(),
                    layer: 1,
                    a: PointNm { x_nm: 0, y_nm: 0 },
                    b: PointNm { x_nm: 10_000_000, y_nm: 0 },
                    width_nm: 150_000,
                }],
                foreign_neighbors: vec![ForeignNeighborTrace {
                    id: "MCLK".into(),
                    peer_kind: CrosstalkPeerKind::ClockOrPeriodic,
                    seg: TraceSeg2D {
                        id: "MCLK".into(),
                        layer: 1,
                        a: PointNm { x_nm: 0, y_nm: 800_000 },
                        b: PointNm { x_nm: 10_000_000, y_nm: 800_000 },
                        width_nm: 150_000,
                    },
                }],
                min_other_pair_edge_mm: 0.762,
                min_general_edge_mm: 0.762,
                min_clock_edge_mm: 1.270,
                skew_recovery_span_mm: Some(25.0),
                max_skew_recovery_span_mm: Some(6.35),
                exit_skew_mm: Some(0.05),
                max_exit_skew_mm: Some(1.27),
            },
        );
        assert_eq!(r9_bad.status, Verdict::Fail);
        assert!(r9_bad.witness.contains("ClockOrPeriodic"));
        assert!(r9_bad.witness.contains("compensated too late"));
    }
}
