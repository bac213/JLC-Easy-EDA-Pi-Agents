use std::collections::VecDeque;

use crate::PointNm;

use super::geometry::{
    area2_nm2, fan_area_3d_mm2, polygon_self_intersects, AuditFinding, AuditPhase, Point3Nm,
    Verdict,
};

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
