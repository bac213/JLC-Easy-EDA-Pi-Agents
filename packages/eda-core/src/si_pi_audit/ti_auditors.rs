use crate::{BoundsNm, PointNm};

use super::geometry::{
    area2_nm2, dist_mm, polygon_self_intersects, segment_segment_dist_mm, AuditFinding,
    AuditPhase, Verdict,
};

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
