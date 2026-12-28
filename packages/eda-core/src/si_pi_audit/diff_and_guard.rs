use crate::PointNm;

use super::geometry::{
    dist_mm, polygon_self_intersects, segment_segment_dist_mm, winding_number, AuditFinding,
    AuditPhase, Verdict,
};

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
