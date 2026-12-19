//! Pure-safe-Rust obstacle-aware serpentine / differential length tuning MVP (V3.2).
//!
//! Grounded in `arXiv:2407.19195v1` (*Obstacle-Aware Length Matching for Printed Circuit Boards*)
//! and Wave-3 Stream 1 `-Effort max` verification rules:
//! - Zero external crates, `#![forbid(unsafe_code)]`, 100% deterministic integer-nm geometry.
//! - Non-monotonic discrete height scanning across cavity heights (never binary-searching obstacle
//!   clearance, so cavities containing isolated islands that block mid-heights yet permit taller
//!   vaults are cleanly solved).
//! - Concentric 45°-mitered differential pair meanders where `m_out = m_in + floor(p * (2 - sqrt(2)))`
//!   maintains conservative perpendicular edge gap `>= p` across all horizontal, vertical, and 45° segments
//!   while producing identical net length gain on both legs (`ΔL == 0`).
//! - Independent 2×nm verification of same-net non-adjacent self-spacing, obstacle rectangles,
//!   inter-leg clearance, and upgraded R3 `audit_diff_pair` (`commit_ready` + non-degradation).
//! - Atomic fail-closed semantics: any verification failure returns `Err(TuneReject)` untouched.

use crate::pathfinder::{
    check_segment_pair_violation_2x, check_segment_rect_violation_2x, TracePrimitive,
};
use crate::si_pi_audit::{audit_diff_pair, DiffPairAuditResult, DiffPairAuditSpec, DiffSegment, Verdict};
use crate::{BoundsNm, PointNm};
use std::collections::{BTreeMap, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuneReject {
    InvalidGeometry(String),
    AlreadyOverTarget,
    NoFit,
    ClearanceViolation,
    SelfPinchViolation,
    CouplingDegraded,
    BudgetExceeded,
}

#[derive(Debug, Clone)]
pub struct TuningZone {
    pub bounds: BoundsNm,
    pub layer: i32,
    pub ref_plane_id: i32,
    pub width_nm: i64,
    pub self_gap_nm: i64,
    pub obstacle_clearance_nm: i64,
    pub miter_nm: i64,
    pub step_nm: i64,
    pub height_step_nm: i64,
    pub obstacles: Vec<BoundsNm>,
}

#[derive(Debug, Clone)]
pub struct SingleTuneRequest {
    pub net: String,
    pub start: PointNm,
    pub end: PointNm,
    pub fixed_tail_len_nm: i64,
    pub target_len_nm: i64,
    pub tol_nm: i64,
    pub zone: TuningZone,
    pub max_candidates: usize,
}

#[derive(Debug, Clone)]
pub struct SingleTuneResult {
    pub points: Vec<PointNm>,
    pub total_len_lo_nm: i128,
    pub total_len_hi_nm: i128,
    pub total_len_mm: f64,
    pub bumps_placed: usize,
    pub candidates_checked: usize,
}

#[derive(Debug, Clone)]
pub struct DiffTuneRequest {
    pub pair_name: String,
    pub pos_net: String,
    pub neg_net: String,
    pub pos_start: PointNm,
    pub pos_end: PointNm,
    pub neg_start: PointNm,
    pub neg_end: PointNm,
    pub pos_fixed_tail_nm: i64,
    pub neg_fixed_tail_nm: i64,
    pub target_len_nm: i64,
    pub tol_nm: i64,
    pub max_skew_mm: f64,
    pub min_edge_gap_mm: f64,
    pub max_edge_gap_mm: f64,
    pub min_parallel_ratio: f64,
    pub max_uncoupled_span_mm: Option<f64>,
    pub zone: TuningZone,
    pub max_candidates: usize,
}

#[derive(Debug, Clone)]
pub struct DiffTuneResult {
    pub pos_points: Vec<PointNm>,
    pub neg_points: Vec<PointNm>,
    pub pos_len_bounds_nm: (i128, i128),
    pub neg_len_bounds_nm: (i128, i128),
    pub before_audit: DiffPairAuditResult,
    pub after_audit: DiffPairAuditResult,
    pub bumps_placed: usize,
    pub candidates_checked: usize,
}

/// Exact integer floor square root on `u128`.
#[inline]
fn isqrt_floor_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros()).div_ceil(2));
    loop {
        let next = (x + n / x) >> 1;
        if next >= x {
            return x;
        }
        x = next;
    }
}

/// Exact conservative integer `[lo, hi]` nm arc-length bounds for a polyline using `i128`.
pub fn polyline_length_bounds_nm(pts: &[PointNm]) -> (i128, i128) {
    let mut lo: i128 = 0;
    let mut hi: i128 = 0;
    for w in pts.windows(2) {
        let dx = i128::from(w[1].x_nm) - i128::from(w[0].x_nm);
        let dy = i128::from(w[1].y_nm) - i128::from(w[0].y_nm);
        let sq = (dx * dx + dy * dy) as u128;
        let r = isqrt_floor_u128(sq);
        lo += r as i128;
        hi += if r * r == sq { r as i128 } else { (r + 1) as i128 };
    }
    (lo, hi)
}

fn polyline_length_mm(pts: &[PointNm]) -> f64 {
    pts.windows(2)
        .map(|w| {
            let dx = (w[1].x_nm - w[0].x_nm) as f64 * 1e-6;
            let dy = (w[1].y_nm - w[0].y_nm) as f64 * 1e-6;
            (dx * dx + dy * dy).sqrt()
        })
        .sum()
}

fn dedup_polyline(pts: Vec<PointNm>) -> Vec<PointNm> {
    let mut out: Vec<PointNm> = Vec::with_capacity(pts.len());
    for p in pts {
        if out.last().copied() != Some(p) {
            out.push(p);
        }
    }
    out
}

fn polyline_to_traces(pts: &[PointNm], net: &str, layer: i32, width_nm: i64) -> Vec<TracePrimitive> {
    pts.windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] != w[1])
        .map(|(idx, w)| TracePrimitive {
            prim_id: (idx + 1) as u32,
            edge_id: format!("{net}_{idx}"),
            group_id: net.to_string(),
            net: net.to_string(),
            layer,
            width_nm,
            a: w[0],
            b: w[1],
        })
        .collect()
}

/// Independent 2×nm check for:
/// 1) every point staying inside `zone.bounds` with half-width inset,
/// 2) every segment clearing every obstacle rectangle (`zone.obstacle_clearance_nm`),
/// 3) every non-adjacent same-net segment pair (`j >= i + 2`) clearing `zone.self_gap_nm`!
pub fn verify_polyline_geometry_2x(pts: &[PointNm], zone: &TuningZone) -> Result<(), TuneReject> {
    if pts.len() < 2 {
        return Err(TuneReject::InvalidGeometry("polyline has < 2 points".into()));
    }
    let hw = zone.width_nm / 2;
    for p in pts {
        if p.x_nm - hw < zone.bounds.min_x_nm
            || p.x_nm + hw > zone.bounds.max_x_nm
            || p.y_nm - hw < zone.bounds.min_y_nm
            || p.y_nm + hw > zone.bounds.max_y_nm
        {
            return Err(TuneReject::ClearanceViolation);
        }
    }
    let traces = polyline_to_traces(pts, "__MEANDER", zone.layer, zone.width_nm);
    // Obstacle checks
    for t in &traces {
        for (oi, &obs) in zone.obstacles.iter().enumerate() {
            if check_segment_rect_violation_2x(
                t,
                obs,
                &format!("__OBS_{oi}"),
                zone.obstacle_clearance_nm,
            )
            .is_some()
            {
                return Err(TuneReject::ClearanceViolation);
            }
        }
    }
    // Same-net non-adjacent self-spacing check:
    // Exempts ONLY:
    //   (1) direct shared-vertex neighbors (`j == i + 1`), AND
    //   (2) a single short 45-deg miter bridge (`j == i + 2`) forming a convex <=90° bend
    //       (`dot(dir_i, dir_j) >= 0` and intermediate bevel turns monotonically with `len(mid) <= width + self_gap`).
    // Any U-turn reversal (`dot < 0`) or non-miter fold-back is NEVER exempt and is caught strictly!
    let miter_bridge_limit = i128::from(zone.width_nm + zone.self_gap_nm);
    let miter_bridge_limit_sq = miter_bridge_limit * miter_bridge_limit;
    for i in 0..traces.len() {
        for j in (i + 2)..traces.len() {
            if j == i + 2 {
                let d_i = (
                    i128::from(traces[i].b.x_nm) - i128::from(traces[i].a.x_nm),
                    i128::from(traces[i].b.y_nm) - i128::from(traces[i].a.y_nm),
                );
                let d_m = (
                    i128::from(traces[i + 1].b.x_nm) - i128::from(traces[i + 1].a.x_nm),
                    i128::from(traces[i + 1].b.y_nm) - i128::from(traces[i + 1].a.y_nm),
                );
                let d_j = (
                    i128::from(traces[j].b.x_nm) - i128::from(traces[j].a.x_nm),
                    i128::from(traces[j].b.y_nm) - i128::from(traces[j].a.y_nm),
                );
                let mid_len_sq = d_m.0 * d_m.0 + d_m.1 * d_m.1;
                let dot_ij = d_i.0 * d_j.0 + d_i.1 * d_j.1;
                let dot_im = d_i.0 * d_m.0 + d_i.1 * d_m.1;
                let dot_mj = d_m.0 * d_j.0 + d_m.1 * d_j.1;
                if mid_len_sq <= miter_bridge_limit_sq && dot_ij >= 0 && dot_im > 0 && dot_mj > 0 {
                    continue;
                }
            }
            let mut ta = traces[i].clone();
            let mut tb = traces[j].clone();
            ta.net = "__SELF_A".into();
            tb.net = "__SELF_B".into();
            if check_segment_pair_violation_2x(&ta, &tb, zone.self_gap_nm).is_some() {
                return Err(TuneReject::SelfPinchViolation);
            }
        }
    }
    Ok(())
}

/// Build a horizontal single-net 45°-mitered bump polyline (`x_start -> x_end` at `y = y0`).
fn build_horizontal_single_bump(
    x_start: i64,
    x_end: i64,
    y0: i64,
    xl: i64,
    xr: i64,
    h: i64,
    side: i64,
    m: i64,
) -> Option<Vec<PointNm>> {
    if xl <= x_start || xr >= x_end || xr - xl < 4 * m || h < 2 * m {
        return None;
    }
    let s = if side >= 0 { 1 } else { -1 };
    let pts = vec![
        PointNm { x_nm: x_start, y_nm: y0 },
        PointNm { x_nm: xl, y_nm: y0 },
        PointNm { x_nm: xl + m, y_nm: y0 + s * m },
        PointNm { x_nm: xl + m, y_nm: y0 + s * (h - m) },
        PointNm { x_nm: xl + 2 * m, y_nm: y0 + s * h },
        PointNm { x_nm: xr - 2 * m, y_nm: y0 + s * h },
        PointNm { x_nm: xr - m, y_nm: y0 + s * (h - m) },
        PointNm { x_nm: xr - m, y_nm: y0 + s * m },
        PointNm { x_nm: xr, y_nm: y0 },
        PointNm { x_nm: x_end, y_nm: y0 },
    ];
    Some(dedup_polyline(pts))
}

/// Build a horizontal multi-bump serpentine (`count` evenly spaced U-bumps of equal height `h`).
fn build_horizontal_single_serpentine(
    x_start: i64,
    x_end: i64,
    y0: i64,
    bump_slots: &[(i64, i64, i64, i64)], // (xl, xr, h, side)
    m: i64,
) -> Option<Vec<PointNm>> {
    let mut pts = vec![PointNm { x_nm: x_start, y_nm: y0 }];
    let mut cur_x = x_start;
    for &(xl, xr, h, side) in bump_slots {
        if xl <= cur_x || xr >= x_end || xr - xl < 4 * m || h < 2 * m {
            return None;
        }
        let s = if side >= 0 { 1 } else { -1 };
        pts.push(PointNm { x_nm: xl, y_nm: y0 });
        pts.push(PointNm { x_nm: xl + m, y_nm: y0 + s * m });
        pts.push(PointNm { x_nm: xl + m, y_nm: y0 + s * (h - m) });
        pts.push(PointNm { x_nm: xl + 2 * m, y_nm: y0 + s * h });
        pts.push(PointNm { x_nm: xr - 2 * m, y_nm: y0 + s * h });
        pts.push(PointNm { x_nm: xr - m, y_nm: y0 + s * (h - m) });
        pts.push(PointNm { x_nm: xr - m, y_nm: y0 + s * m });
        pts.push(PointNm { x_nm: xr, y_nm: y0 });
        cur_x = xr;
    }
    pts.push(PointNm { x_nm: x_end, y_nm: y0 });
    Some(dedup_polyline(pts))
}

#[inline]
fn swap_xy(p: PointNm) -> PointNm {
    PointNm { x_nm: p.y_nm, y_nm: p.x_nm }
}

fn swap_bounds(b: BoundsNm) -> BoundsNm {
    BoundsNm {
        min_x_nm: b.min_y_nm,
        min_y_nm: b.min_x_nm,
        max_x_nm: b.max_y_nm,
        max_y_nm: b.max_x_nm,
    }
}

fn swap_zone(z: &TuningZone) -> TuningZone {
    TuningZone {
        bounds: swap_bounds(z.bounds),
        obstacles: z.obstacles.iter().copied().map(swap_bounds).collect(),
        ..z.clone()
    }
}

/// Deterministic obstacle-aware single-net serpentine tuning on a horizontal or vertical span.
/// Uses non-monotonic discrete height scanning (handling isolated cavity islands!).
pub fn tune_single_span(req: &SingleTuneRequest) -> Result<SingleTuneResult, TuneReject> {
    let is_h = req.start.y_nm == req.end.y_nm && req.start.x_nm != req.end.x_nm;
    let is_v = req.start.x_nm == req.end.x_nm && req.start.y_nm != req.end.y_nm;
    if !is_h && !is_v {
        return Err(TuneReject::InvalidGeometry(
            "MVP single-span tuning requires an axis-aligned H or V segment".into(),
        ));
    }
    if req.zone.width_nm <= 0 || req.zone.self_gap_nm <= 0 || req.tol_nm < 0 {
        return Err(TuneReject::InvalidGeometry("non-positive width/gap or negative tol".into()));
    }

    // Canonicalize into left-to-right horizontal frame
    let transposed = is_v;
    let z = if transposed { swap_zone(&req.zone) } else { req.zone.clone() };
    let mut p_a = if transposed { swap_xy(req.start) } else { req.start };
    let mut p_b = if transposed { swap_xy(req.end) } else { req.end };
    let reversed = p_a.x_nm > p_b.x_nm;
    if reversed {
        std::mem::swap(&mut p_a, &mut p_b);
    }

    let base_pts = vec![p_a, p_b];
    verify_polyline_geometry_2x(&base_pts, &z)?;
    let (base_lo, base_hi) = polyline_length_bounds_nm(&base_pts);
    let tail = i128::from(req.fixed_tail_len_nm);
    let target = i128::from(req.target_len_nm);
    let tol = i128::from(req.tol_nm);

    if base_lo + tail >= target - tol && base_hi + tail <= target + tol {
        let mut out_pts = base_pts;
        if reversed {
            out_pts.reverse();
        }
        if transposed {
            out_pts = out_pts.into_iter().map(swap_xy).collect();
        }
        return Ok(SingleTuneResult {
            total_len_mm: polyline_length_mm(&out_pts) + req.fixed_tail_len_nm as f64 * 1e-6,
            points: out_pts,
            total_len_lo_nm: base_lo + tail,
            total_len_hi_nm: base_hi + tail,
            bumps_placed: 0,
            candidates_checked: 1,
        });
    }
    if base_lo + tail > target + tol {
        return Err(TuneReject::AlreadyOverTarget);
    }

    let m = z.miter_nm.max(50_000);
    let pitch_min = z.width_nm + z.self_gap_nm;
    // Left vertical leg sits at xl + m while right top miter starts at xr - 2m;
    // requiring bw >= 3m + pitch_min guarantees dx >= pitch_min (no miter self-pinch).
    let min_bump_w = (4 * m).max(3 * m + pitch_min);
    let min_h = (2 * m).max(pitch_min);
    let h_step = z.height_step_nm.max(50_000);
    let x_step = z.step_nm.max(100_000);
    let span = p_b.x_nm - p_a.x_nm;
    let margin = (z.width_nm + z.self_gap_nm).max(100_000);
    let max_cands = req.max_candidates.max(64);
    let mut checked = 0usize;
    // Exact mitered U-bump length gain formula: 2*h - (8 - 4*sqrt(2))*m (nm)
    let miter_loss_nm = ((8.0 - 4.0 * std::f64::consts::SQRT_2) * (m as f64)).round() as i128;

    let mut best: Option<(i128, usize, Vec<PointNm>, (i128, i128))> = None;

    // Try 1..=6 bumps with NON-MONOTONIC height scan across BOTH sides (+1, -1)
    for num_bumps in 1..=6usize {
        let avail = span - 2 * margin;
        if avail <= 0 {
            break;
        }
        let min_needed_x = (num_bumps as i64) * min_bump_w + ((num_bumps.saturating_sub(1)) as i64) * pitch_min;
        if avail < min_needed_x {
            break;
        }
        let max_bump_w = (avail - ((num_bumps.saturating_sub(1)) as i64) * pitch_min) / (num_bumps as i64);
        // Sample bump widths (compact first, then wider to vault around isolated islands!)
        let mut widths = vec![min_bump_w];
        if max_bump_w > min_bump_w {
            let mid_w = min_bump_w + (max_bump_w - min_bump_w) / 2;
            if mid_w > min_bump_w {
                widths.push(mid_w);
            }
            widths.push(max_bump_w);
        }

        for &bw in &widths {
            let group_w = (num_bumps as i64) * bw + ((num_bumps.saturating_sub(1)) as i64) * pitch_min;
            let slack = (avail - group_w).max(0);
            let mut offsets = vec![0i64];
            if slack > 0 {
                let mut off = x_step;
                while off < slack && offsets.len() < 8 {
                    offsets.push(off);
                    off += x_step;
                }
                offsets.push(slack);
            }

            let max_h_pos = z.bounds.max_y_nm - p_a.y_nm - z.width_nm / 2;
            let max_h_neg = p_a.y_nm - z.bounds.min_y_nm - z.width_nm / 2;
            let patterns: &[(i64, bool)] = if num_bumps == 1 {
                &[(1, false), (-1, false)]
            } else {
                &[(1, false), (-1, false), (1, true), (-1, true)]
            };

            for &(side, alternate) in patterns {
                let max_h = if alternate {
                    max_h_pos.min(max_h_neg)
                } else if side > 0 {
                    max_h_pos
                } else {
                    max_h_neg
                };
                if max_h < min_h {
                    continue;
                }
                for &off in &offsets {
                    // Non-monotonic scan over discrete heights [min_h..=max_h] whose
                    // analytical mitered length hits [target - tol, target + tol] (no wasted checks!).
                    let mut h = min_h;
                    while h <= max_h {
                        let est_len = base_lo + tail + (num_bumps as i128) * (2 * i128::from(h) - miter_loss_nm);
                        if (est_len - target).abs() > tol + 30_000 {
                            h += h_step;
                            continue;
                        }
                        checked += 1;
                        if checked > max_cands {
                            if let Some((_, nb, pts, (lo, hi))) = best {
                                let mut out_pts = pts;
                                if reversed {
                                    out_pts.reverse();
                                }
                                if transposed {
                                    out_pts = out_pts.into_iter().map(swap_xy).collect();
                                }
                                return Ok(SingleTuneResult {
                                    total_len_mm: polyline_length_mm(&out_pts) + req.fixed_tail_len_nm as f64 * 1e-6,
                                    points: out_pts,
                                    total_len_lo_nm: lo + tail,
                                    total_len_hi_nm: hi + tail,
                                    bumps_placed: nb,
                                    candidates_checked: checked,
                                });
                            }
                            return Err(TuneReject::BudgetExceeded);
                        }

                        let mut slots = Vec::with_capacity(num_bumps);
                        let mut x_cur = p_a.x_nm + margin + off;
                        for bi in 0..num_bumps {
                            let s_bump = if alternate && (bi % 2 == 1) { -side } else { side };
                            slots.push((x_cur, x_cur + bw, h, s_bump));
                            x_cur += bw + pitch_min;
                        }
                        if let Some(cand) = if num_bumps == 1 {
                            build_horizontal_single_bump(
                                p_a.x_nm,
                                p_b.x_nm,
                                p_a.y_nm,
                                slots[0].0,
                                slots[0].1,
                                slots[0].2,
                                slots[0].3,
                                m,
                            )
                        } else {
                            build_horizontal_single_serpentine(p_a.x_nm, p_b.x_nm, p_a.y_nm, &slots, m)
                        } {
                            let (lo, hi) = polyline_length_bounds_nm(&cand);
                            if lo + tail >= target - tol && hi + tail <= target + tol {
                                if verify_polyline_geometry_2x(&cand, &z).is_ok() {
                                    let err = ((lo + hi) / 2 + tail - target).abs();
                                    let take = match &best {
                                        None => true,
                                        Some((be, bnb, _, _)) => (err, num_bumps) < (*be, *bnb),
                                    };
                                    if take {
                                        best = Some((err, num_bumps, cand, (lo, hi)));
                                    }
                                }
                            }
                        }
                        h += h_step;
                    }
                }
            }
        }
    }

    // Independent split dual-cavity pass (Wave-4 S5 fix): handles asymmetric/opposite-side
    // cavities (e.g., upper opening on left + lower opening on right) that uniform grids miss.
    if best.is_none() && checked < max_cands && span >= 2 * margin + 2 * min_bump_w + pitch_min {
        let obs_pad = z.width_nm / 2 + z.obstacle_clearance_nm;
        let x_min_leg = p_a.x_nm + margin;
        let x_max_leg = p_b.x_nm - margin;
        let mut x_anchors: Vec<i64> = vec![x_min_leg, x_max_leg];
        let mut gx = x_min_leg + x_step;
        while gx < x_max_leg && x_anchors.len() < 40 {
            x_anchors.push(gx);
            gx += x_step;
        }
        // Seed exact obstacle-edge openings and midpoints so off-grid cavities are hit cleanly
        let mut obs_edges: Vec<i64> = vec![p_a.x_nm, p_b.x_nm];
        for o in &z.obstacles {
            if o.max_x_nm >= p_a.x_nm && o.min_x_nm <= p_b.x_nm {
                obs_edges.push(o.min_x_nm.clamp(p_a.x_nm, p_b.x_nm));
                obs_edges.push(o.max_x_nm.clamp(p_a.x_nm, p_b.x_nm));
            }
        }
        obs_edges.sort_unstable();
        obs_edges.dedup();
        for w_pair in obs_edges.windows(2) {
            let gap_lo = w_pair[0];
            let gap_hi = w_pair[1];
            let mid = gap_lo + (gap_hi - gap_lo) / 2;
            let xl_mid = mid - min_bump_w / 2;
            if xl_mid >= x_min_leg && xl_mid + min_bump_w <= x_max_leg {
                x_anchors.push(xl_mid);
            }
            let xl_edge = gap_lo + obs_pad - m;
            if xl_edge >= x_min_leg && xl_edge + min_bump_w <= x_max_leg {
                x_anchors.push(xl_edge);
            }
        }
        x_anchors.sort_unstable();
        x_anchors.dedup();

        // Collect feasible single cavities (xl, xr, h, side, gain_nm)
        let mut cavities: Vec<(i64, i64, i64, i64, i128)> = Vec::new();
        for &side in &[1i64, -1i64] {
            let max_h = if side > 0 {
                z.bounds.max_y_nm - p_a.y_nm - z.width_nm / 2
            } else {
                p_a.y_nm - z.bounds.min_y_nm - z.width_nm / 2
            };
            if max_h < min_h {
                continue;
            }
            for &xl in &x_anchors {
                let xr = xl + min_bump_w;
                if xr > x_max_leg {
                    continue;
                }
                let mut h = min_h;
                while h <= max_h && checked < max_cands {
                    checked += 1;
                    if let Some(single_cand) =
                        build_horizontal_single_bump(p_a.x_nm, p_b.x_nm, p_a.y_nm, xl, xr, h, side, m)
                    {
                        if verify_polyline_geometry_2x(&single_cand, &z).is_ok() {
                            let (slo, shi) = polyline_length_bounds_nm(&single_cand);
                            let smid = (slo + shi) / 2;
                            let gain = smid - base_lo;
                            cavities.push((xl, xr, h, side, gain));
                        }
                    }
                    h += h_step;
                }
            }
        }

        // Pair disjoint cavities whose combined gain hits [target - tol, target + tol]
        let need_gain = target - tail - base_lo;
        let pair_window = tol + 40_000;
        'pair_search: for i in 0..cavities.len() {
            let c1 = cavities[i];
            for j in (i + 1)..cavities.len() {
                let c2 = cavities[j];
                let (left, right) = if c1.0 <= c2.0 { (c1, c2) } else { (c2, c1) };
                let min_sep = if left.3 == right.3 { pitch_min } else { z.width_nm + z.self_gap_nm };
                if left.1 + min_sep > right.0 {
                    continue;
                }
                let est_gain = left.4 + right.4;
                if (est_gain - need_gain).abs() > pair_window {
                    continue;
                }
                checked += 1;
                if checked > max_cands {
                    break 'pair_search;
                }
                let slots = [(left.0, left.1, left.2, left.3), (right.0, right.1, right.2, right.3)];
                if let Some(cand) = build_horizontal_single_serpentine(p_a.x_nm, p_b.x_nm, p_a.y_nm, &slots, m) {
                    let (lo, hi) = polyline_length_bounds_nm(&cand);
                    if lo + tail >= target - tol && hi + tail <= target + tol {
                        if verify_polyline_geometry_2x(&cand, &z).is_ok() {
                            let err = ((lo + hi) / 2 + tail - target).abs();
                            let take = match &best {
                                None => true,
                                Some((be, bnb, _, _)) => (err, 2usize) < (*be, *bnb),
                            };
                            if take {
                                best = Some((err, 2usize, cand, (lo, hi)));
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some((_, nb, mut pts, (lo, hi))) = best {
        if reversed {
            pts.reverse();
        }
        if transposed {
            pts = pts.into_iter().map(swap_xy).collect();
        }
        Ok(SingleTuneResult {
            total_len_mm: polyline_length_mm(&pts) + req.fixed_tail_len_nm as f64 * 1e-6,
            points: pts,
            total_len_lo_nm: lo + tail,
            total_len_hi_nm: hi + tail,
            bumps_placed: nb,
            candidates_checked: checked,
        })
    } else {
        Err(TuneReject::NoFit)
    }
}

/// Build concentric 45°-mitered differential pair meander on horizontal coupled tracks
/// (`y_lo < y_hi`, `p = y_hi - y_lo`, bending toward `side in {+1, -1}`).
/// Maintains exact perpendicular spacing `p` across all horizontal, vertical, and 45° segments
/// with mathematically identical net length gain on both legs!
fn build_horizontal_diff_bump(
    x_start: i64,
    x_end: i64,
    y_lo: i64,
    y_hi: i64,
    xl_inner: i64,
    xr_inner: i64,
    h: i64,
    side: i64,
    m_in: i64,
) -> Option<(Vec<PointNm>, Vec<PointNm>)> {
    let p = y_hi - y_lo;
    if p <= 0 || m_in <= 0 {
        return None;
    }
    // Exact conservative concentric miter offset: floor guarantees perp dist >= p (never 0.3nm short!)
    let m_out = m_in + ((p as f64) * (2.0 - std::f64::consts::SQRT_2)).floor() as i64;
    if xr_inner - xl_inner < 2 * m_in + 10_000 || h < m_in + m_out + 10_000 {
        return None;
    }

    // Build bump assuming `side = +1` (upward); for `side = -1`, mirror Y across midpoint `(y_lo + y_hi)`
    let build_up = |x_l: i64, x_r: i64, y_bot: i64, y_top: i64| -> Option<(Vec<PointNm>, Vec<PointNm>)> {
        let lo_enter = x_l - m_out;
        let lo_exit = x_r + m_out;
        let hi_enter = (x_l - p) - m_in;
        let hi_exit = (x_r + p) + m_in;
        if lo_enter <= x_start || hi_enter <= x_start || lo_exit >= x_end || hi_exit >= x_end {
            return None;
        }
        // Lower leg (`y_bot`): outer on bottom corners (`m_out`), inner on top corners (`m_in`)
        let lo_pts = vec![
            PointNm { x_nm: x_start, y_nm: y_bot },
            PointNm { x_nm: x_l - m_out, y_nm: y_bot },
            PointNm { x_nm: x_l, y_nm: y_bot + m_out },
            PointNm { x_nm: x_l, y_nm: y_bot + h - m_in },
            PointNm { x_nm: x_l + m_in, y_nm: y_bot + h },
            PointNm { x_nm: x_r - m_in, y_nm: y_bot + h },
            PointNm { x_nm: x_r, y_nm: y_bot + h - m_in },
            PointNm { x_nm: x_r, y_nm: y_bot + m_out },
            PointNm { x_nm: x_r + m_out, y_nm: y_bot },
            PointNm { x_nm: x_end, y_nm: y_bot },
        ];
        // Upper leg (`y_top = y_bot + p`): inner on bottom corners (`m_in`), outer on top corners (`m_out`)
        let hi_pts = vec![
            PointNm { x_nm: x_start, y_nm: y_top },
            PointNm { x_nm: x_l - p - m_in, y_nm: y_top },
            PointNm { x_nm: x_l - p, y_nm: y_top + m_in },
            PointNm { x_nm: x_l - p, y_nm: y_top + h - m_out },
            PointNm { x_nm: x_l - p + m_out, y_nm: y_top + h },
            PointNm { x_nm: x_r + p - m_out, y_nm: y_top + h },
            PointNm { x_nm: x_r + p, y_nm: y_top + h - m_out },
            PointNm { x_nm: x_r + p, y_nm: y_top + m_in },
            PointNm { x_nm: x_r + p + m_in, y_nm: y_top },
            PointNm { x_nm: x_end, y_nm: y_top },
        ];
        Some((dedup_polyline(lo_pts), dedup_polyline(hi_pts)))
    };

    if side >= 0 {
        build_up(xl_inner, xr_inner, y_lo, y_hi)
    } else {
        // Mirror vertically around `y_sum = y_lo + y_hi` so `y_lo <-> y_hi` and upward becomes downward!
        let y_sum = y_lo + y_hi;
        let (bot_up, top_up) = build_up(xl_inner, xr_inner, y_lo, y_hi)?;
        let flip = |pts: Vec<PointNm>| -> Vec<PointNm> {
            pts.into_iter()
                .map(|pt| PointNm { x_nm: pt.x_nm, y_nm: y_sum - pt.y_nm })
                .collect()
        };
        // After flipping around y_lo+y_hi: top_up (started at y_hi) maps to y_lo, bot_up maps to y_hi!
        Some((flip(top_up), flip(bot_up)))
    }
}

fn pts_to_diff_segs(pts: &[PointNm], layer: i32, width_nm: i64, ref_plane_id: i32) -> Vec<DiffSegment> {
    pts.windows(2)
        .filter(|w| w[0] != w[1])
        .map(|w| DiffSegment {
            a: w[0],
            b: w[1],
            layer,
            width_nm,
            ref_plane_id,
        })
        .collect()
}

/// Deterministic obstacle-aware differential pair synchronous length tuning MVP.
/// Guarantees zero self-pinch, zero obstacle collision, exact inter-leg clearance,
/// R3 `commit_ready == true`, and atomic fail-closed rollback on any failure.
pub fn tune_diff_pair_span(req: &DiffTuneRequest) -> Result<DiffTuneResult, TuneReject> {
    let is_h = req.pos_start.y_nm == req.pos_end.y_nm
        && req.neg_start.y_nm == req.neg_end.y_nm
        && req.pos_start.x_nm == req.neg_start.x_nm
        && req.pos_end.x_nm == req.neg_end.x_nm
        && req.pos_start.x_nm != req.pos_end.x_nm
        && req.pos_start.y_nm != req.neg_start.y_nm;
    let is_v = req.pos_start.x_nm == req.pos_end.x_nm
        && req.neg_start.x_nm == req.neg_end.x_nm
        && req.pos_start.y_nm == req.neg_start.y_nm
        && req.pos_end.y_nm == req.neg_end.y_nm
        && req.pos_start.y_nm != req.pos_end.y_nm
        && req.pos_start.x_nm != req.neg_start.x_nm;
    if !is_h && !is_v {
        return Err(TuneReject::InvalidGeometry(
            "MVP diff-pair tuning requires aligned parallel H or V coupled spans".into(),
        ));
    }

    let transposed = is_v;
    let z = if transposed { swap_zone(&req.zone) } else { req.zone.clone() };
    let mut p0 = if transposed { swap_xy(req.pos_start) } else { req.pos_start };
    let mut p1 = if transposed { swap_xy(req.pos_end) } else { req.pos_end };
    let mut n0 = if transposed { swap_xy(req.neg_start) } else { req.neg_start };
    let mut n1 = if transposed { swap_xy(req.neg_end) } else { req.neg_end };
    let reversed = p0.x_nm > p1.x_nm;
    if reversed {
        std::mem::swap(&mut p0, &mut p1);
        std::mem::swap(&mut n0, &mut n1);
    }

    let pos_is_lo = p0.y_nm < n0.y_nm;
    let (y_lo, y_hi) = if pos_is_lo { (p0.y_nm, n0.y_nm) } else { (n0.y_nm, p0.y_nm) };
    let pitch = y_hi - y_lo;
    let edge_gap_nm = pitch - z.width_nm;
    if edge_gap_nm < (req.min_edge_gap_mm * 1e6).floor() as i64 {
        return Err(TuneReject::ClearanceViolation);
    }

    let mk_audit = |pos_pts: &[PointNm], neg_pts: &[PointNm]| -> DiffPairAuditResult {
        audit_diff_pair(&DiffPairAuditSpec {
            rule_id: format!("R3_TUNE_{}", req.pair_name),
            pair_name: req.pair_name.clone(),
            pos_segments: pts_to_diff_segs(pos_pts, z.layer, z.width_nm, z.ref_plane_id),
            neg_segments: pts_to_diff_segs(neg_pts, z.layer, z.width_nm, z.ref_plane_id),
            pos_via_height_nm: req.pos_fixed_tail_nm,
            neg_via_height_nm: req.neg_fixed_tail_nm,
            pos_vias: vec![],
            neg_vias: vec![],
            max_skew_mm: req.max_skew_mm,
            min_edge_gap_mm: req.min_edge_gap_mm,
            max_edge_gap_mm: req.max_edge_gap_mm,
            min_parallel_ratio: req.min_parallel_ratio,
            cos_angle_min: 0.95,
            max_uncoupled_span_mm: req.max_uncoupled_span_mm,
        })
    };

    let base_pos = vec![p0, p1];
    let base_neg = vec![n0, n1];
    verify_polyline_geometry_2x(&base_pos, &z)?;
    verify_polyline_geometry_2x(&base_neg, &z)?;
    let before_audit = mk_audit(&base_pos, &base_neg);

    let (bp_lo, bp_hi) = polyline_length_bounds_nm(&base_pos);
    let (bn_lo, bn_hi) = polyline_length_bounds_nm(&base_neg);
    let tp = i128::from(req.pos_fixed_tail_nm);
    let tn = i128::from(req.neg_fixed_tail_nm);
    let target = i128::from(req.target_len_nm);
    let tol = i128::from(req.tol_nm);

    if bp_lo + tp > target + tol || bn_lo + tn > target + tol {
        return Err(TuneReject::AlreadyOverTarget);
    }

    let restore = |mut pts: Vec<PointNm>| -> Vec<PointNm> {
        if reversed {
            pts.reverse();
        }
        if transposed {
            pts = pts.into_iter().map(swap_xy).collect();
        }
        pts
    };

    if bp_lo + tp >= target - tol
        && bp_hi + tp <= target + tol
        && bn_lo + tn >= target - tol
        && bn_hi + tn <= target + tol
        && before_audit.commit_ready
    {
        return Ok(DiffTuneResult {
            pos_points: restore(base_pos),
            neg_points: restore(base_neg),
            pos_len_bounds_nm: (bp_lo + tp, bp_hi + tp),
            neg_len_bounds_nm: (bn_lo + tn, bn_hi + tn),
            before_audit: before_audit.clone(),
            after_audit: before_audit,
            bumps_placed: 0,
            candidates_checked: 1,
        });
    }

    let m_in = z.miter_nm.max(50_000);
    let m_out = m_in + ((pitch as f64) * (2.0 - std::f64::consts::SQRT_2)).floor() as i64;
    let inter_leg_clr = edge_gap_nm.min(z.self_gap_nm);
    let min_inner_w = (2 * m_in + 50_000).max(z.width_nm + z.self_gap_nm);
    let min_h = (m_in + m_out + 50_000).max(pitch + z.width_nm + z.self_gap_nm);
    let h_step = z.height_step_nm.max(50_000);
    let x_step = z.step_nm.max(100_000);
    let margin = (p0.x_nm + pitch + m_out + z.width_nm + z.self_gap_nm).max(p0.x_nm + 200_000);
    let right_limit = (p1.x_nm - pitch - m_out - z.width_nm - z.self_gap_nm).min(p1.x_nm - 200_000);
    if right_limit - margin < min_inner_w {
        return Err(TuneReject::NoFit);
    }

    let max_cands = req.max_candidates.max(64);
    let mut checked = 0usize;
    let mut best: Option<(i128, Vec<PointNm>, Vec<PointNm>, (i128, i128), (i128, i128), DiffPairAuditResult)> = None;

    let max_inner_w = right_limit - margin;
    let mut widths = vec![min_inner_w];
    if max_inner_w > min_inner_w {
        let mid = min_inner_w + (max_inner_w - min_inner_w) / 2;
        if mid > min_inner_w {
            widths.push(mid);
        }
        widths.push(max_inner_w);
    }

    for &iw in &widths {
        let slack = (right_limit - margin - iw).max(0);
        let mut offsets = vec![0i64];
        if slack > 0 {
            let mut off = x_step;
            while off < slack && offsets.len() < 8 {
                offsets.push(off);
                off += x_step;
            }
            offsets.push(slack);
        }

        for &side in &[1i64, -1i64] {
            let max_h = if side > 0 {
                z.bounds.max_y_nm - y_hi - z.width_nm / 2
            } else {
                y_lo - z.bounds.min_y_nm - z.width_nm / 2
            };
            if max_h < min_h {
                continue;
            }
            for &off in &offsets {
                let xl = margin + off;
                let xr = xl + iw;
                let mut h = min_h;
                while h <= max_h {
                    checked += 1;
                    if checked > max_cands {
                        break;
                    }
                    if let Some((lo_pts, hi_pts)) =
                        build_horizontal_diff_bump(p0.x_nm, p1.x_nm, y_lo, y_hi, xl, xr, h, side, m_in)
                    {
                        let (pos_pts, neg_pts) = if pos_is_lo { (lo_pts, hi_pts) } else { (hi_pts, lo_pts) };
                        let (pl_lo, pl_hi) = polyline_length_bounds_nm(&pos_pts);
                        let (nl_lo, nl_hi) = polyline_length_bounds_nm(&neg_pts);
                        let pos_ok = pl_lo + tp >= target - tol && pl_hi + tp <= target + tol;
                        let neg_ok = nl_lo + tn >= target - tol && nl_hi + tn <= target + tol;
                        if pos_ok && neg_ok {
                            if verify_polyline_geometry_2x(&pos_pts, &z).is_ok()
                                && verify_polyline_geometry_2x(&neg_pts, &z).is_ok()
                            {
                                // Independent inter-leg 2x-nm clearance verification!
                                let tp_tr = polyline_to_traces(&pos_pts, &req.pos_net, z.layer, z.width_nm);
                                let tn_tr = polyline_to_traces(&neg_pts, &req.neg_net, z.layer, z.width_nm);
                                let inter_clean = tp_tr.iter().all(|a| {
                                    tn_tr
                                        .iter()
                                        .all(|b| check_segment_pair_violation_2x(a, b, inter_leg_clr).is_none())
                                });
                                if inter_clean {
                                    let after = mk_audit(&pos_pts, &neg_pts);
                                    if after.finding.status == Verdict::Pass && after.commit_ready {
                                        let err = ((pl_lo + pl_hi) / 2 + tp - target)
                                            .abs()
                                            .max(((nl_lo + nl_hi) / 2 + tn - target).abs());
                                        let take = match &best {
                                            None => true,
                                            Some((be, _, _, _, _, _)) => err < *be,
                                        };
                                        if take {
                                            best = Some((
                                                err,
                                                pos_pts,
                                                neg_pts,
                                                (pl_lo + tp, pl_hi + tp),
                                                (nl_lo + tn, nl_hi + tn),
                                                after,
                                            ));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    h += h_step;
                }
            }
        }
    }

    if let Some((_, pos_pts, neg_pts, pb, nb, after)) = best {
        Ok(DiffTuneResult {
            pos_points: restore(pos_pts),
            neg_points: restore(neg_pts),
            pos_len_bounds_nm: pb,
            neg_len_bounds_nm: nb,
            before_audit,
            after_audit: after,
            bumps_placed: 1,
            candidates_checked: checked,
        })
    } else if checked >= max_cands {
        Err(TuneReject::BudgetExceeded)
    } else {
        Err(TuneReject::NoFit)
    }
}

// ============================================================================
// Deep #1 V2: Pure i128 Femtosecond Cross-Layer Delay Engine, JLCPCB 2/4/6L
// Stackups, Parametric Dinic Max-Flow Collaborative Slot Partitioning & MSDTW
// ============================================================================

/// Default microstrip propagation slowness on FR-4 (er_eff = 3.10 -> 5,873 fs/mm).
pub const DEFAULT_MICROSTRIP_FS_PER_MM: u64 = 5_873;
/// Default stripline propagation slowness on FR-4 (er = 4.20 -> 6,836 fs/mm).
pub const DEFAULT_STRIPLINE_FS_PER_MM: u64 = 6_836;
/// Default plated through-hole via barrel slowness on FR-4 (9,500 fs/mm).
pub const DEFAULT_VIA_BARREL_FS_PER_MM: u64 = 9_500;
/// Default lumped via pad/antipad capacitive delay (0.5 * Z0 * C_via = 6,250 fs).
pub const DEFAULT_VIA_PAD_CAP_FS: u64 = 6_250;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LayerPropagationKind {
    Microstrip,
    Stripline,
    DualStripline,
    CoplanarWaveguide,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerTimingEntry {
    pub layer_id: i32,
    pub kind: LayerPropagationKind,
    /// Conservative propagation slowness bounds in femtoseconds per millimetre (`fs/mm`).
    /// For exact calibrated values, set `delay_lo_fs_per_mm == delay_hi_fs_per_mm`.
    pub delay_lo_fs_per_mm: u64,
    pub delay_hi_fs_per_mm: u64,
    /// Physical Z-elevation of this copper layer from board top in nanometres (for via barrel Z-span).
    pub z_elevation_nm: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViaDelayModel {
    /// Plated barrel effective slowness in `fs/mm` (typically 8_500..11_000 fs/mm in FR-4).
    pub barrel_fs_per_mm: u64,
    /// Lumped pad + antipad capacitive delay per via transition in `fs` (e.g. 6_250 fs).
    pub pad_cap_fs: u64,
    /// Optional additional delay per mm of unused through-hole stub (0 if back-drilled/blind).
    pub stub_extra_fs_per_mm: u64,
    /// Hard upper bound on unused stub length before returning `ViaStubExcessive` (0 = disabled).
    pub max_stub_nm: i64,
}

impl Default for ViaDelayModel {
    fn default() -> Self {
        Self {
            barrel_fs_per_mm: DEFAULT_VIA_BARREL_FS_PER_MM,
            pad_cap_fs: DEFAULT_VIA_PAD_CAP_FS,
            stub_extra_fs_per_mm: 0,
            max_stub_nm: 0,
        }
    }
}

/// Built-in JLCPCB (嘉立创) standard 2/4/6-layer FR-4 stackup presets (1.6 mm nominal).
/// Copper layer IDs follow EasyEDA Pro / JLCPCB native numbering:
/// Top = 1, Bottom = 2, Inner1 = 15, Inner2 = 16, Inner3 = 17, Inner4 = 18.
/// All presets support per-layer caller overrides via `with_layer_override` / `with_er_override`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JlcpcbStackupPreset {
    /// 2-layer 1.6 mm FR-4 (Top=1, Bottom=2, microstrip er_eff=3.10 -> 5,873 fs/mm).
    Fr4TwoLayer16mm,
    /// 4-layer 1.6 mm FR-4 JLC04161H-7628 (outer 1/2 microstrip 5,873 fs/mm; inner 15/16 stripline 6,836 fs/mm).
    Fr4FourLayerJlc04161h7628,
    /// 4-layer 1.6 mm FR-4 JLC04161H-3313 (outer 1/2 microstrip 5,873 fs/mm; inner 15/16 stripline 6,836 fs/mm).
    Fr4FourLayerJlc04161h3313,
    /// 6-layer 1.6 mm FR-4 JLC06161H-3313 (outer 1/2 microstrip 5,873 fs/mm; inner 15/16/17/18 stripline 6,836 fs/mm).
    Fr4SixLayerJlc06161h3313,
}

#[derive(Debug, Clone)]
pub struct LayerStackupTiming {
    pub layers: BTreeMap<i32, LayerTimingEntry>,
    pub via_model: ViaDelayModel,
}

impl LayerStackupTiming {
    pub fn jlcpcb_preset(preset: JlcpcbStackupPreset) -> Self {
        let mut layers = BTreeMap::new();
        let mut add = |id: i32, kind: LayerPropagationKind, slow: u64, z_nm: i64| {
            layers.insert(
                id,
                LayerTimingEntry {
                    layer_id: id,
                    kind,
                    delay_lo_fs_per_mm: slow,
                    delay_hi_fs_per_mm: slow,
                    z_elevation_nm: z_nm,
                },
            );
        };
        match preset {
            JlcpcbStackupPreset::Fr4TwoLayer16mm => {
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
            JlcpcbStackupPreset::Fr4FourLayerJlc04161h7628 => {
                // JLC04161H-7628: ~0.21mm prepreg + 1.065mm core + ~0.21mm prepreg (~1.6mm finish)
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(15, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 210_000);
                add(16, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_390_000);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
            JlcpcbStackupPreset::Fr4FourLayerJlc04161h3313 => {
                // JLC04161H-3313: ~0.10mm prepreg + 1.265mm core + ~0.10mm prepreg (~1.6mm finish)
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(15, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 100_000);
                add(16, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_500_000);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
            JlcpcbStackupPreset::Fr4SixLayerJlc06161h3313 => {
                // JLC06161H-3313 6-layer standard stackup (~1.6mm finish)
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(15, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 135_000);
                add(16, LayerPropagationKind::DualStripline, DEFAULT_STRIPLINE_FS_PER_MM, 535_000);
                add(17, LayerPropagationKind::DualStripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_065_000);
                add(18, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_465_000);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
        }
        Self {
            layers,
            via_model: ViaDelayModel::default(),
        }
    }

    pub fn with_layer_override(mut self, entry: LayerTimingEntry) -> Self {
        self.layers.insert(entry.layer_id, entry);
        self
    }

    pub fn with_er_override(
        mut self,
        layer_id: i32,
        kind: LayerPropagationKind,
        er_eff_milli: u32,
        z_elevation_nm: i64,
    ) -> Self {
        let (lo, hi) = delay_fs_per_mm_bounds_from_er_milli(er_eff_milli);
        self.layers.insert(
            layer_id,
            LayerTimingEntry {
                layer_id,
                kind,
                delay_lo_fs_per_mm: lo,
                delay_hi_fs_per_mm: hi,
                z_elevation_nm,
            },
        );
        self
    }

    pub fn with_via_model(mut self, via_model: ViaDelayModel) -> Self {
        self.via_model = via_model;
        self
    }
}

/// Conservative integer delay interval `[lo_fs, hi_fs]` in femtoseconds (1 ps = 1_000 fs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBoundsFs {
    pub lo_fs: i128,
    pub hi_fs: i128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FixedCopperRun {
    pub layer: i32,
    pub len_lo_nm: i128,
    pub len_hi_nm: i128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FixedViaTransition {
    pub from_layer: i32,
    pub to_layer: i32,
    /// Unused through-hole stub length in nm (e.g., `board_thickness - |z(to)-z(from)|` for PTH).
    pub unused_stub_nm: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuneRejectV2 {
    Base(TuneReject),
    MissingStackupLayer(i32),
    ViaStubExcessive {
        layer_from: i32,
        layer_to: i32,
        stub_nm: i64,
        max_stub_nm: i64,
    },
    IntraPairSkewExceeded {
        lane_id: String,
        skew_fs: i128,
        max_skew_fs: i128,
    },
    /// Exact Min-Cut Hall certificate proving why no slot budget partition exists.
    SlotBudgetInfeasible {
        deficient_lanes: Vec<String>,
        saturated_regions: Vec<usize>,
        total_deficit_fs: i128,
    },
    CrossLaneClearanceViolation {
        lane_a: String,
        lane_b: String,
        min_gap_nm: i64,
        required_gap_nm: i64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetDelaySpec {
    ExplicitFs { target_fs: i128, tol_fs: i128 },
    AutoSlowestLane { headroom_fs: i128, tol_fs: i128 },
    RelativeToReference {
        ref_lane_index: usize,
        offset_fs: i128,
        tol_fs: i128,
    },
}

#[derive(Debug, Clone)]
pub struct SharedCavityRegion {
    pub region_id: usize,
    pub layer: i32,
    pub bounds: BoundsNm,
    pub static_obstacles: Vec<BoundsNm>,
    /// Indices into `BusDelayTuneRequest.lanes` directly bordering this cavity (len == 1 or 2).
    pub neighbor_lanes: Vec<usize>,
}

#[derive(Debug, Clone)]
pub enum BusLaneTuneKind {
    Single {
        net: String,
        start: PointNm,
        end: PointNm,
        fixed_runs: Vec<FixedCopperRun>,
        fixed_vias: Vec<FixedViaTransition>,
    },
    DiffPair {
        pair_name: String,
        pos_net: String,
        neg_net: String,
        pos_start: PointNm,
        pos_end: PointNm,
        neg_start: PointNm,
        neg_end: PointNm,
        pos_fixed_runs: Vec<FixedCopperRun>,
        neg_fixed_runs: Vec<FixedCopperRun>,
        pos_fixed_vias: Vec<FixedViaTransition>,
        neg_fixed_vias: Vec<FixedViaTransition>,
        max_intra_skew_fs: i128,
        min_edge_gap_mm: f64,
        max_edge_gap_mm: f64,
        min_parallel_ratio: f64,
        max_uncoupled_span_mm: Option<f64>,
    },
}

#[derive(Debug, Clone)]
pub struct BusTuneLaneSpec {
    pub lane_id: String,
    pub tune_layer: i32,
    pub ref_plane_id: i32,
    pub width_nm: i64,
    pub self_gap_nm: i64,
    pub miter_nm: i64,
    pub step_nm: i64,
    pub height_step_nm: i64,
    pub kind: BusLaneTuneKind,
}

#[derive(Debug, Clone)]
pub struct BusDelayTuneRequest {
    pub group_name: String,
    pub stackup: LayerStackupTiming,
    pub target: TargetDelaySpec,
    pub inter_lane_clearance_nm: i64,
    pub obstacle_clearance_nm: i64,
    pub lanes: Vec<BusTuneLaneSpec>,
    pub regions: Vec<SharedCavityRegion>,
    pub max_candidates_per_lane: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CavitySplitMode {
    Exclusive { owner_lane: usize },
    TransverseYFence { fence_y_nm: i64, guard_nm: i64 },
    LongitudinalXFence { cut_x_nm: i64, guard_nm: i64 },
}

#[derive(Debug, Clone)]
pub struct RegionAllocation {
    pub region_id: usize,
    pub capacity_fs: i128,
    pub allocated_by_lane_fs: Vec<(usize, i128)>,
    pub split_mode: CavitySplitMode,
}

#[derive(Debug, Clone)]
pub struct SlotBudgetPlan {
    pub target_delay_fs: i128,
    pub tol_fs: i128,
    pub peak_utilization_permille: u32,
    pub allocations: Vec<RegionAllocation>,
    pub exclusive_zones: Vec<TuningZone>,
    pub required_ext_nm: Vec<i128>,
}

#[derive(Debug, Clone)]
pub struct TunedBusLaneOutput {
    pub lane_id: String,
    pub pos_points: Vec<PointNm>,
    pub neg_points: Option<Vec<PointNm>>,
    pub achieved_delay: DelayBoundsFs,
    pub bumps_placed: usize,
    pub diff_audit: Option<DiffPairAuditResult>,
}

#[derive(Debug, Clone)]
pub struct BusDelayTuneResult {
    pub slot_plan: SlotBudgetPlan,
    pub lanes: Vec<TunedBusLaneOutput>,
    pub max_group_skew_fs: i128,
}

/// Pure-integer helper: convert milli-scale `er_eff` (e.g. 3_100 = 3.100) to `[lo, hi]` fs/mm.
pub fn delay_fs_per_mm_bounds_from_er_milli(er_eff_milli: u32) -> (u64, u64) {
    // c0^-1 = 3_335.640952 fs/mm -> 3_335_641 in 1e-3 fs/mm
    let base: u128 = 3_335_641u128 * 3_335_641u128;
    let scaled: u128 = base * u128::from(er_eff_milli);
    let q = scaled / 1_000_000_000u128;
    let r = isqrt_floor_u128(q);
    let exact = r * r == q && (scaled % 1_000_000_000u128 == 0);
    let hi = if exact { r } else { r + 1 };
    (r as u64, hi as u64)
}

/// Fail-closed propagation delay accumulator across multi-layer copper runs and vias.
pub fn compute_route_delay_fs(
    runs: &[FixedCopperRun],
    vias: &[FixedViaTransition],
    stackup: &LayerStackupTiming,
) -> Result<DelayBoundsFs, TuneRejectV2> {
    let mut lo: i128 = 0;
    let mut hi: i128 = 0;
    for r in runs {
        let entry = stackup
            .layers
            .get(&r.layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(r.layer))?;
        lo += (r.len_lo_nm * i128::from(entry.delay_lo_fs_per_mm)) / 1_000_000;
        hi += (r.len_hi_nm * i128::from(entry.delay_hi_fs_per_mm) + 999_999) / 1_000_000;
    }
    for v in vias {
        let z_from = stackup
            .layers
            .get(&v.from_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(v.from_layer))?
            .z_elevation_nm;
        let z_to = stackup
            .layers
            .get(&v.to_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(v.to_layer))?
            .z_elevation_nm;
        if stackup.via_model.max_stub_nm > 0 && v.unused_stub_nm > stackup.via_model.max_stub_nm {
            return Err(TuneRejectV2::ViaStubExcessive {
                layer_from: v.from_layer,
                layer_to: v.to_layer,
                stub_nm: v.unused_stub_nm,
                max_stub_nm: stackup.via_model.max_stub_nm,
            });
        }
        let z_span = i128::from((z_to - z_from).abs());
        let barrel_lo = (z_span * i128::from(stackup.via_model.barrel_fs_per_mm)) / 1_000_000;
        let barrel_hi = (z_span * i128::from(stackup.via_model.barrel_fs_per_mm) + 999_999) / 1_000_000;
        let stub = i128::from(v.unused_stub_nm.max(0));
        let stub_lo = (stub * i128::from(stackup.via_model.stub_extra_fs_per_mm)) / 1_000_000;
        let stub_hi = (stub * i128::from(stackup.via_model.stub_extra_fs_per_mm) + 999_999) / 1_000_000;
        let pad_cap = i128::from(stackup.via_model.pad_cap_fs);
        lo += barrel_lo + stub_lo + pad_cap;
        hi += barrel_hi + stub_hi + pad_cap;
    }
    Ok(DelayBoundsFs { lo_fs: lo, hi_fs: hi })
}

// --- Pure `std` Dinic Max-Flow (`i128` capacities) ---

#[derive(Clone)]
struct DinicEdge {
    to: usize,
    rev: usize,
    cap: i128,
}

struct DinicGraph {
    adj: Vec<Vec<DinicEdge>>,
    level: Vec<i32>,
    iter: Vec<usize>,
}

impl DinicGraph {
    fn new(n: usize) -> Self {
        Self {
            adj: vec![Vec::new(); n],
            level: vec![-1; n],
            iter: vec![0; n],
        }
    }

    fn add_edge(&mut self, from: usize, to: usize, cap: i128) -> (usize, usize) {
        let f_idx = self.adj[from].len();
        let t_idx = self.adj[to].len();
        self.adj[from].push(DinicEdge { to, rev: t_idx, cap });
        self.adj[to].push(DinicEdge { to: from, rev: f_idx, cap: 0 });
        (from, f_idx)
    }

    fn bfs(&mut self, s: usize, t: usize) -> bool {
        self.level.fill(-1);
        let mut q = VecDeque::new();
        self.level[s] = 0;
        q.push_back(s);
        while let Some(u) = q.pop_front() {
            for e in &self.adj[u] {
                if e.cap > 0 && self.level[e.to] < 0 {
                    self.level[e.to] = self.level[u] + 1;
                    q.push_back(e.to);
                }
            }
        }
        self.level[t] >= 0
    }

    fn dfs(&mut self, u: usize, t: usize, pushed: i128) -> i128 {
        if u == t || pushed == 0 {
            return pushed;
        }
        while self.iter[u] < self.adj[u].len() {
            let idx = self.iter[u];
            let (to, rev, cap) = {
                let e = &self.adj[u][idx];
                (e.to, e.rev, e.cap)
            };
            if cap > 0 && self.level[to] == self.level[u] + 1 {
                let tr = self.dfs(to, t, pushed.min(cap));
                if tr > 0 {
                    self.adj[u][idx].cap -= tr;
                    self.adj[to][rev].cap += tr;
                    return tr;
                }
            }
            self.iter[u] += 1;
        }
        0
    }

    fn max_flow(&mut self, s: usize, t: usize) -> i128 {
        let mut flow = 0i128;
        while self.bfs(s, t) {
            self.iter.fill(0);
            loop {
                let pushed = self.dfs(s, t, i128::MAX / 4);
                if pushed == 0 {
                    break;
                }
                flow += pushed;
            }
        }
        flow
    }

    fn reachable_from(&self, s: usize) -> Vec<bool> {
        let mut vis = vec![false; self.adj.len()];
        let mut q = VecDeque::new();
        vis[s] = true;
        q.push_back(s);
        while let Some(u) = q.pop_front() {
            for e in &self.adj[u] {
                if e.cap > 0 && !vis[e.to] {
                    vis[e.to] = true;
                    q.push_back(e.to);
                }
            }
        }
        vis
    }
}

/// Pure-integer conservative miter loss `ceil((8 - 4*sqrt(2)) * m)` in nm.
#[inline]
fn miter_loss_ceil_nm(m: i64) -> i128 {
    let m128 = i128::from(m.max(0));
    let sq = 32u128 * (m128 as u128) * (m128 as u128);
    let floor_4sqrt2_m = isqrt_floor_u128(sq) as i128;
    8 * m128 - floor_4sqrt2_m
}

#[derive(Clone, Copy)]
struct LaneGeomInfo {
    is_horizontal: bool,
    span_lo: i64,
    span_hi: i64,
    /// Outer copper envelope perpendicular to lane axis: `[perp_bot_edge, perp_top_edge]`.
    perp_bot_edge: i64,
    perp_top_edge: i64,
    center_lo: i64,
    center_hi: i64,
    min_h_nm: i64,
    min_bump_w_nm: i64,
    pitch_min_nm: i64,
    margin_nm: i64,
    miter_loss_nm: i128,
}

fn lane_geom_info(lane: &BusTuneLaneSpec) -> Result<LaneGeomInfo, TuneRejectV2> {
    if lane.width_nm <= 0 || lane.self_gap_nm <= 0 {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
            "non-positive lane width/self_gap".into(),
        )));
    }
    let hw = lane.width_nm / 2;
    let m = lane.miter_nm.max(50_000);
    let pitch_min = lane.width_nm + lane.self_gap_nm;
    let min_bump_w = (4 * m).max(3 * m + pitch_min);
    let min_h = (2 * m).max(pitch_min);
    let margin = pitch_min.max(100_000);
    let miter_loss = miter_loss_ceil_nm(m);

    match &lane.kind {
        BusLaneTuneKind::Single { start, end, .. } => {
            let is_h = start.y_nm == end.y_nm && start.x_nm != end.x_nm;
            let is_v = start.x_nm == end.x_nm && start.y_nm != end.y_nm;
            if !is_h && !is_v {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "V2 bus lane span must be axis-aligned H or V".into(),
                )));
            }
            let (s_lo, s_hi, c) = if is_h {
                (start.x_nm.min(end.x_nm), start.x_nm.max(end.x_nm), start.y_nm)
            } else {
                (start.y_nm.min(end.y_nm), start.y_nm.max(end.y_nm), start.x_nm)
            };
            Ok(LaneGeomInfo {
                is_horizontal: is_h,
                span_lo: s_lo,
                span_hi: s_hi,
                perp_bot_edge: c - hw,
                perp_top_edge: c + hw,
                center_lo: c,
                center_hi: c,
                min_h_nm: min_h,
                min_bump_w_nm: min_bump_w,
                pitch_min_nm: pitch_min,
                margin_nm: margin,
                miter_loss_nm: miter_loss,
            })
        }
        BusLaneTuneKind::DiffPair {
            pos_start,
            pos_end,
            neg_start,
            neg_end,
            ..
        } => {
            let is_h = pos_start.y_nm == pos_end.y_nm
                && neg_start.y_nm == neg_end.y_nm
                && pos_start.x_nm == neg_start.x_nm
                && pos_end.x_nm == neg_end.x_nm
                && pos_start.x_nm != pos_end.x_nm
                && pos_start.y_nm != neg_start.y_nm;
            let is_v = pos_start.x_nm == pos_end.x_nm
                && neg_start.x_nm == neg_end.x_nm
                && pos_start.y_nm == neg_start.y_nm
                && pos_end.y_nm == neg_end.y_nm
                && pos_start.y_nm != pos_end.y_nm
                && pos_start.x_nm != neg_start.x_nm;
            if !is_h && !is_v {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "V2 diff-pair lane requires aligned parallel H or V spans".into(),
                )));
            }
            let (s_lo, s_hi, c_lo, c_hi) = if is_h {
                (
                    pos_start.x_nm.min(pos_end.x_nm),
                    pos_start.x_nm.max(pos_end.x_nm),
                    pos_start.y_nm.min(neg_start.y_nm),
                    pos_start.y_nm.max(neg_start.y_nm),
                )
            } else {
                (
                    pos_start.y_nm.min(pos_end.y_nm),
                    pos_start.y_nm.max(pos_end.y_nm),
                    pos_start.x_nm.min(neg_start.x_nm),
                    pos_start.x_nm.max(neg_start.x_nm),
                )
            };
            let pair_p = c_hi - c_lo;
            let m_out = m + ((pair_p as f64) * (2.0 - std::f64::consts::SQRT_2)).floor() as i64;
            let diff_min_h = (m + m_out + 50_000).max(pair_p + pitch_min);
            Ok(LaneGeomInfo {
                is_horizontal: is_h,
                span_lo: s_lo,
                span_hi: s_hi,
                perp_bot_edge: c_lo - hw,
                perp_top_edge: c_hi + hw,
                center_lo: c_lo,
                center_hi: c_hi,
                min_h_nm: diff_min_h,
                min_bump_w_nm: (2 * m + 50_000).max(pitch_min) + 2 * pair_p + 2 * m_out,
                pitch_min_nm: pitch_min,
                margin_nm: (pair_p + m_out + pitch_min).max(200_000),
                miter_loss_nm: miter_loss_ceil_nm(m),
            })
        }
    }
}

fn lane_baseline_delay_fs(
    lane: &BusTuneLaneSpec,
    stackup: &LayerStackupTiming,
) -> Result<(DelayBoundsFs, Option<DelayBoundsFs>), TuneRejectV2> {
    let _ = stackup
        .layers
        .get(&lane.tune_layer)
        .ok_or(TuneRejectV2::MissingStackupLayer(lane.tune_layer))?;
    match &lane.kind {
        BusLaneTuneKind::Single {
            start,
            end,
            fixed_runs,
            fixed_vias,
            ..
        } => {
            let (sl, sh) = polyline_length_bounds_nm(&[*start, *end]);
            let mut runs = Vec::with_capacity(fixed_runs.len() + 1);
            runs.push(FixedCopperRun {
                layer: lane.tune_layer,
                len_lo_nm: sl,
                len_hi_nm: sh,
            });
            runs.extend_from_slice(fixed_runs);
            let d = compute_route_delay_fs(&runs, fixed_vias, stackup)?;
            Ok((d, None))
        }
        BusLaneTuneKind::DiffPair {
            pos_start,
            pos_end,
            neg_start,
            neg_end,
            pos_fixed_runs,
            neg_fixed_runs,
            pos_fixed_vias,
            neg_fixed_vias,
            ..
        } => {
            let (pl, ph) = polyline_length_bounds_nm(&[*pos_start, *pos_end]);
            let (nl, nh) = polyline_length_bounds_nm(&[*neg_start, *neg_end]);
            let mut pr = Vec::with_capacity(pos_fixed_runs.len() + 1);
            pr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: pl, len_hi_nm: ph });
            pr.extend_from_slice(pos_fixed_runs);
            let mut nr = Vec::with_capacity(neg_fixed_runs.len() + 1);
            nr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: nl, len_hi_nm: nh });
            nr.extend_from_slice(neg_fixed_runs);
            let pd = compute_route_delay_fs(&pr, pos_fixed_vias, stackup)?;
            let nd = compute_route_delay_fs(&nr, neg_fixed_vias, stackup)?;
            Ok((pd, Some(nd)))
        }
    }
}

/// Conservative integer cavity capacity `Cap_i` in femtoseconds (Fang–Guo Eq. 2),
/// accounting for inter-lane guard, static obstacle slices, and non-convex `h_min` dead-zone.
fn estimate_region_capacity_fs(
    region: &SharedCavityRegion,
    lanes: &[BusTuneLaneSpec],
    geoms: &[LaneGeomInfo],
    req: &BusDelayTuneRequest,
) -> Result<i128, TuneRejectV2> {
    if region.neighbor_lanes.is_empty() {
        return Ok(0);
    }
    let layer_entry = req
        .stackup
        .layers
        .get(&region.layer)
        .ok_or(TuneRejectV2::MissingStackupLayer(region.layer))?;

    // Check against the tightest bordering lane (or 2 bordering lanes)
    let first_idx = region.neighbor_lanes[0];
    let g0 = geoms[first_idx];
    let is_h = g0.is_horizontal;

    let (reg_par_lo, reg_par_hi, reg_perp_lo, reg_perp_hi) = if is_h {
        (
            region.bounds.min_x_nm,
            region.bounds.max_x_nm,
            region.bounds.min_y_nm,
            region.bounds.max_y_nm,
        )
    } else {
        (
            region.bounds.min_y_nm,
            region.bounds.max_y_nm,
            region.bounds.min_x_nm,
            region.bounds.max_x_nm,
        )
    };

    // Determine usable perpendicular depth H_avail inside region
    let (perp_usable_lo, perp_usable_hi, ref_geom) = if region.neighbor_lanes.len() == 1 {
        let l0 = &lanes[first_idx];
        // Determine whether region sits above or below lane `first_idx`
        let above = reg_perp_hi > g0.center_hi;
        let (ulo, uhi) = if above {
            (g0.perp_top_edge, reg_perp_hi - l0.width_nm / 2 - req.inter_lane_clearance_nm.min(req.obstacle_clearance_nm))
        } else {
            (reg_perp_lo + l0.width_nm / 2 + req.inter_lane_clearance_nm.min(req.obstacle_clearance_nm), g0.perp_bot_edge)
        };
        // Note: outer boundary of 1-neighbor cavity allows copper up to region edge inset by width/2 + guard
        let (ulo_c, uhi_c) = if above {
            (g0.perp_top_edge, reg_perp_hi - req.inter_lane_clearance_nm)
        } else {
            (reg_perp_lo + req.inter_lane_clearance_nm, g0.perp_bot_edge)
        };
        (ulo.min(ulo_c), uhi.max(uhi_c), g0)
    } else {
        let a = region.neighbor_lanes[0];
        let b = region.neighbor_lanes[1];
        let (lo_i, hi_i) = if geoms[a].center_lo <= geoms[b].center_lo { (a, b) } else { (b, a) };
        let ulo = geoms[lo_i].perp_top_edge;
        let uhi = geoms[hi_i].perp_bot_edge - req.inter_lane_clearance_nm;
        let rg = if geoms[lo_i].min_h_nm >= geoms[hi_i].min_h_nm {
            geoms[lo_i]
        } else {
            geoms[hi_i]
        };
        (ulo, uhi, rg)
    };

    // Intersect along-span range with bordering lanes' usable bump window
    let mut par_lo = reg_par_lo;
    let mut par_hi = reg_par_hi;
    for &li in &region.neighbor_lanes {
        let gl = geoms[li];
        par_lo = par_lo.max(gl.span_lo + gl.margin_nm);
        par_hi = par_hi.min(gl.span_hi - gl.margin_nm);
    }
    if par_hi <= par_lo || perp_usable_hi <= perp_usable_lo {
        return Ok(0);
    }

    // Partition along-span [par_lo, par_hi] by static obstacle edges to compute exact piece-wise height
    let mut cuts = vec![par_lo, par_hi];
    let obs_pad = lanes[first_idx].width_nm / 2 + req.obstacle_clearance_nm;
    for obs in &region.static_obstacles {
        let (o_lo, o_hi) = if is_h {
            (obs.min_x_nm - obs_pad, obs.max_x_nm + obs_pad)
        } else {
            (obs.min_y_nm - obs_pad, obs.max_y_nm + obs_pad)
        };
        if o_lo > par_lo && o_lo < par_hi {
            cuts.push(o_lo);
        }
        if o_hi > par_lo && o_hi < par_hi {
            cuts.push(o_hi);
        }
    }
    cuts.sort_unstable();
    cuts.dedup();

    let mut total_ext_nm: i128 = 0;
    for w in cuts.windows(2) {
        let seg_lo = w[0];
        let seg_hi = w[1];
        let seg_w = seg_hi - seg_lo;
        if seg_w < ref_geom.min_bump_w_nm {
            continue;
        }
        let mut h_avail = perp_usable_hi - perp_usable_lo;
        // Shrink h_avail by any static obstacle overlapping this x-slice
        for obs in &region.static_obstacles {
            let (ox_lo, ox_hi, oy_lo, oy_hi) = if is_h {
                (obs.min_x_nm - obs_pad, obs.max_x_nm + obs_pad, obs.min_y_nm, obs.max_y_nm)
            } else {
                (obs.min_y_nm - obs_pad, obs.max_y_nm + obs_pad, obs.min_x_nm, obs.max_x_nm)
            };
            if ox_hi > seg_lo && ox_lo < seg_hi {
                // Compute clearance from the bordering lane's edge to obstacle
                let best_side = if region.neighbor_lanes.len() == 1 {
                    let above = reg_perp_hi > g0.center_hi;
                    if above {
                        (oy_lo - obs_pad - g0.center_hi).max(0)
                    } else {
                        (g0.center_lo - (oy_hi + obs_pad)).max(0)
                    }
                } else {
                    let lo_side = (oy_lo - obs_pad - perp_usable_lo).max(0);
                    let hi_side = (perp_usable_hi - (oy_hi + obs_pad)).max(0);
                    lo_side.max(hi_side)
                };
                h_avail = h_avail.min(best_side);
            }
        }
        if h_avail < ref_geom.min_h_nm {
            continue; // Dead-zone: cannot fit even a single legal 45-deg U-bump
        }
        let n_b = (seg_w + ref_geom.pitch_min_nm) / (ref_geom.min_bump_w_nm + ref_geom.pitch_min_nm);
        if n_b <= 0 {
            continue;
        }
        let gain_per_bump = (2 * i128::from(h_avail) - ref_geom.miter_loss_nm).max(0);
        total_ext_nm += i128::from(n_b) * gain_per_bump;
    }

    Ok((total_ext_nm * i128::from(layer_entry.delay_lo_fs_per_mm)) / 1_000_000)
}

/// Stage 1: Compute baseline delays, solve 10-round parametric bipartite Dinic Max-Flow (Eq. 1-4),
/// and partition pairwise-disjoint exclusive `TuningZone`s (Exclusive / Y-Fence / X-Fence).
pub fn plan_bus_slot_budgets(req: &BusDelayTuneRequest) -> Result<SlotBudgetPlan, TuneRejectV2> {
    let m = req.lanes.len();
    if m == 0 {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry("empty bus delay group".into())));
    }

    let mut geoms = Vec::with_capacity(m);
    let mut base_delays = Vec::with_capacity(m);
    let mut lane_rates_lo = Vec::with_capacity(m);
    let mut lane_rates_hi = Vec::with_capacity(m);

    for lane in &req.lanes {
        geoms.push(lane_geom_info(lane)?);
        let entry = req
            .stackup
            .layers
            .get(&lane.tune_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(lane.tune_layer))?;
        lane_rates_lo.push(entry.delay_lo_fs_per_mm);
        lane_rates_hi.push(entry.delay_hi_fs_per_mm);
        let (d_pos, d_neg_opt) = lane_baseline_delay_fs(lane, &req.stackup)?;
        let eff = if let Some(d_neg) = d_neg_opt {
            DelayBoundsFs {
                lo_fs: d_pos.lo_fs.min(d_neg.lo_fs),
                hi_fs: d_pos.hi_fs.max(d_neg.hi_fs),
            }
        } else {
            d_pos
        };
        base_delays.push(eff);
    }

    let (target_delay_fs, tol_fs) = match req.target {
        TargetDelaySpec::ExplicitFs { target_fs, tol_fs } => (target_fs, tol_fs),
        TargetDelaySpec::AutoSlowestLane { headroom_fs, tol_fs } => {
            let slowest = base_delays.iter().map(|d| d.hi_fs).max().unwrap_or(0);
            (slowest + headroom_fs, tol_fs)
        }
        TargetDelaySpec::RelativeToReference {
            ref_lane_index,
            offset_fs,
            tol_fs,
        } => {
            if ref_lane_index >= m {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "ref_lane_index out of range".into(),
                )));
            }
            (base_delays[ref_lane_index].hi_fs + offset_fs, tol_fs)
        }
    };
    if tol_fs < 0 {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry("negative tol_fs".into())));
    }

    let mut req_fs = vec![0i128; m];
    let mut required_ext_nm = vec![0i128; m];
    for j in 0..m {
        if base_delays[j].lo_fs > target_delay_fs + tol_fs {
            return Err(TuneRejectV2::Base(TuneReject::AlreadyOverTarget));
        }
        if base_delays[j].lo_fs >= target_delay_fs - tol_fs
            && base_delays[j].hi_fs <= target_delay_fs + tol_fs
        {
            req_fs[j] = 0;
            required_ext_nm[j] = 0;
        } else {
            let base_mid = (base_delays[j].lo_fs + base_delays[j].hi_fs) / 2;
            let need = (target_delay_fs - base_mid).max(0);
            req_fs[j] = need;
            let rate = i128::from(lane_rates_lo[j].max(1));
            required_ext_nm[j] = (need * 1_000_000) / rate;
        }
    }

    let r_cnt = req.regions.len();
    let mut caps_fs = Vec::with_capacity(r_cnt);
    for reg in &req.regions {
        for &li in &reg.neighbor_lanes {
            if li >= m {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "region neighbor lane index out of bounds".into(),
                )));
            }
        }
        caps_fs.push(estimate_region_capacity_fs(reg, &req.lanes, &geoms, req)?);
    }

    let total_req: i128 = req_fs.iter().sum();
    let s_node = 0usize;
    let r_base = 1usize;
    let l_base = 1 + r_cnt;
    let t_node = 1 + r_cnt + m;
    let n_nodes = t_node + 1;

    let build_and_solve = |alpha_permille: u32| -> (i128, DinicGraph, Vec<Vec<(usize, usize, usize)>>) {
        let mut g = DinicGraph::new(n_nodes);
        let mut rl_edges: Vec<Vec<(usize, usize, usize)>> = vec![Vec::new(); r_cnt];
        for (i, reg) in req.regions.iter().enumerate() {
            let scaled_cap = (caps_fs[i] * i128::from(alpha_permille)) / 1000;
            if scaled_cap > 0 {
                g.add_edge(s_node, r_base + i, scaled_cap);
                for &j in &reg.neighbor_lanes {
                    if req_fs[j] > 0 && req.lanes[j].tune_layer == reg.layer {
                        let (u, eidx) = g.add_edge(r_base + i, l_base + j, scaled_cap.min(req_fs[j]));
                        rl_edges[i].push((j, u, eidx));
                    }
                }
            }
        }
        for j in 0..m {
            if req_fs[j] > 0 {
                g.add_edge(l_base + j, t_node, req_fs[j]);
            }
        }
        let flow = g.max_flow(s_node, t_node);
        (flow, g, rl_edges)
    };

    let (peak_util, flow_matrix) = if total_req == 0 {
        (0u32, vec![Vec::new(); r_cnt])
    } else {
        let (max_f, g_full, _) = build_and_solve(1000);
        if max_f < total_req {
            // Exact Hall Min-Cut certificate from residual reachability
            let reach = g_full.reachable_from(s_node);
            let mut deficient_lanes = Vec::new();
            for j in 0..m {
                if req_fs[j] > 0 {
                    // Remaining capacity on edge (l_base + j -> t_node)
                    let rem = g_full.adj[l_base + j]
                        .iter()
                        .find(|e| e.to == t_node)
                        .map_or(0, |e| e.cap);
                    if rem > 0 {
                        deficient_lanes.push(req.lanes[j].lane_id.clone());
                    }
                }
            }
            let mut saturated_regions = Vec::new();
            for (i, reg) in req.regions.iter().enumerate() {
                if !reach[r_base + i]
                    && reg.neighbor_lanes.iter().any(|&j| !reach[l_base + j] && req_fs[j] > 0)
                {
                    saturated_regions.push(reg.region_id);
                }
            }
            return Err(TuneRejectV2::SlotBudgetInfeasible {
                deficient_lanes,
                saturated_regions,
                total_deficit_fs: total_req - max_f,
            });
        }

        // 10-round parametric binary search for minimum peak region utilization alpha* in [1, 1000]
        let mut lo = 1u32;
        let mut hi = 1000u32;
        for _ in 0..10 {
            if lo >= hi {
                break;
            }
            let mid = (lo + hi) / 2;
            let (f_mid, _, _) = build_and_solve(mid);
            if f_mid >= total_req {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        let (_, g_opt, rl_edges) = build_and_solve(hi);
        let mut allocs = vec![Vec::new(); r_cnt];
        for i in 0..r_cnt {
            for &(j, u, eidx) in &rl_edges[i] {
                let rev_idx = g_opt.adj[u][eidx].rev;
                let rev_to = g_opt.adj[u][eidx].to;
                let pushed = g_opt.adj[rev_to][rev_idx].cap;
                if pushed > 0 {
                    allocs[i].push((j, pushed));
                }
            }
        }
        (hi, allocs)
    };

    // Build initial minimal tight TuningZones around each lane's baseline copper envelope
    let mut zones: Vec<TuningZone> = (0..m)
        .map(|j| {
            let l = &req.lanes[j];
            let g = geoms[j];
            let b = if g.is_horizontal {
                BoundsNm {
                    min_x_nm: g.span_lo - l.width_nm / 2,
                    min_y_nm: g.perp_bot_edge,
                    max_x_nm: g.span_hi + l.width_nm / 2,
                    max_y_nm: g.perp_top_edge,
                }
            } else {
                BoundsNm {
                    min_x_nm: g.perp_bot_edge,
                    min_y_nm: g.span_lo - l.width_nm / 2,
                    max_x_nm: g.perp_top_edge,
                    max_y_nm: g.span_hi + l.width_nm / 2,
                }
            };
            TuningZone {
                bounds: b,
                layer: l.tune_layer,
                ref_plane_id: l.ref_plane_id,
                width_nm: l.width_nm,
                self_gap_nm: l.self_gap_nm,
                obstacle_clearance_nm: req.obstacle_clearance_nm,
                miter_nm: l.miter_nm,
                step_nm: l.step_nm,
                height_step_nm: l.height_step_nm,
                obstacles: Vec::new(),
            }
        })
        .collect();

    // 3-Mode deterministic physical geometry partitioning into pairwise-disjoint exclusive zones
    let c_inter = req.inter_lane_clearance_nm.max(0);
    let mut allocations = Vec::with_capacity(r_cnt);

    for (i, reg) in req.regions.iter().enumerate() {
        let flows = &flow_matrix[i];
        let is_h = reg
            .neighbor_lanes
            .first()
            .map_or(true, |&li| geoms[li].is_horizontal);

        let split_mode = if flows.len() <= 1 {
            // Mode A: Exclusive cavity ownership (or unused cavity)
            let owner = flows
                .first()
                .map(|&(li, _)| li)
                .or_else(|| reg.neighbor_lanes.first().copied())
                .unwrap_or(0);
            if let Some(&(own_li, flow_val)) = flows.first() {
                if flow_val > 0 {
                    let g_own = geoms[own_li];
                    if reg.neighbor_lanes.len() == 1 {
                        if is_h {
                            zones[own_li].bounds.min_x_nm = zones[own_li].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                            zones[own_li].bounds.max_x_nm = zones[own_li].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                            zones[own_li].bounds.min_y_nm = zones[own_li].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                            zones[own_li].bounds.max_y_nm = zones[own_li].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                        } else {
                            zones[own_li].bounds.min_x_nm = zones[own_li].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                            zones[own_li].bounds.max_x_nm = zones[own_li].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                            zones[own_li].bounds.min_y_nm = zones[own_li].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                            zones[own_li].bounds.max_y_nm = zones[own_li].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                        }
                    } else {
                        let other = if reg.neighbor_lanes[0] == own_li {
                            reg.neighbor_lanes[1]
                        } else {
                            reg.neighbor_lanes[0]
                        };
                        let g_oth = geoms[other];
                        if is_h {
                            zones[own_li].bounds.min_x_nm = zones[own_li].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                            zones[own_li].bounds.max_x_nm = zones[own_li].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                            if g_own.center_lo > g_oth.center_lo {
                                // Owner is upper lane -> extends down to other's top edge + c_inter
                                zones[own_li].bounds.min_y_nm =
                                    zones[own_li].bounds.min_y_nm.min(g_oth.perp_top_edge + c_inter);
                            } else {
                                // Owner is lower lane -> extends up to other's bottom edge - c_inter
                                zones[own_li].bounds.max_y_nm =
                                    zones[own_li].bounds.max_y_nm.max(g_oth.perp_bot_edge - c_inter);
                            }
                        } else {
                            zones[own_li].bounds.min_y_nm = zones[own_li].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                            zones[own_li].bounds.max_y_nm = zones[own_li].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                            if g_own.center_lo > g_oth.center_lo {
                                zones[own_li].bounds.min_x_nm =
                                    zones[own_li].bounds.min_x_nm.min(g_oth.perp_top_edge + c_inter);
                            } else {
                                zones[own_li].bounds.max_x_nm =
                                    zones[own_li].bounds.max_x_nm.max(g_oth.perp_bot_edge - c_inter);
                            }
                        }
                    }
                    zones[own_li].obstacles.extend_from_slice(&reg.static_obstacles);
                }
            }
            CavitySplitMode::Exclusive { owner_lane: owner }
        } else {
            // Both neighboring lanes received positive flow in this shared cavity!
            let (l_a, f_a) = flows[0];
            let (l_b, f_b) = flows[1];
            let ((lo_l, f_lo), (hi_l, f_hi)) = if geoms[l_a].center_lo <= geoms[l_b].center_lo {
                ((l_a, f_a), (l_b, f_b))
            } else {
                ((l_b, f_b), (l_a, f_a))
            };
            let g_lo = geoms[lo_l];
            let g_hi = geoms[hi_l];
            let h_avail = g_hi.perp_bot_edge - g_lo.perp_top_edge - c_inter;
            let h_step = req.lanes[lo_l].height_step_nm.max(50_000);

            if h_avail >= g_lo.min_h_nm + g_hi.min_h_nm {
                // Mode B: Transverse Fence (vertical height split with full c_inter guard band)
                let surplus = h_avail - g_lo.min_h_nm - g_hi.min_h_nm;
                let share_lo = ((i128::from(surplus) * f_lo) / (f_lo + f_hi).max(1)) as i64;
                let h_lo = (g_lo.min_h_nm + (share_lo / h_step) * h_step)
                    .clamp(g_lo.min_h_nm, h_avail - g_hi.min_h_nm);
                let lo_max = g_lo.perp_top_edge + h_lo;
                let hi_min = lo_max + c_inter;
                let fence = lo_max + (c_inter + 1) / 2;
                if is_h {
                    zones[lo_l].bounds.min_x_nm = zones[lo_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(lo_max);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[hi_l].bounds.max_x_nm = zones[hi_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(hi_min);
                } else {
                    zones[lo_l].bounds.min_y_nm = zones[lo_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(lo_max);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[hi_l].bounds.max_y_nm = zones[hi_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(hi_min);
                }
                zones[lo_l].obstacles.extend_from_slice(&reg.static_obstacles);
                zones[hi_l].obstacles.extend_from_slice(&reg.static_obstacles);
                CavitySplitMode::TransverseYFence {
                    fence_y_nm: fence,
                    guard_nm: c_inter,
                }
            } else {
                // Mode C: Longitudinal X-Fence (virtual opposite-half obstacle boxes)
                let (p_lo, p_hi) = if is_h {
                    (reg.bounds.min_x_nm.max(g_lo.span_lo), reg.bounds.max_x_nm.min(g_lo.span_hi))
                } else {
                    (reg.bounds.min_y_nm.max(g_lo.span_lo), reg.bounds.max_y_nm.min(g_lo.span_hi))
                };
                let step = req.lanes[lo_l].step_nm.max(50_000);
                let raw_cut = p_lo + (((i128::from(p_hi - p_lo) * f_lo) / (f_lo + f_hi).max(1)) as i64);
                let cut = p_lo + (((raw_cut - p_lo) / step) * step).clamp(step, (p_hi - p_lo - step).max(0));
                let obs_clr = req.obstacle_clearance_nm.max(0);
                let half_gap_lo = ((c_inter + 1) / 2 - obs_clr).max(0);
                let half_gap_hi = (c_inter / 2 - obs_clr).max(0);
                if is_h {
                    zones[lo_l].bounds.min_x_nm = zones[lo_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(g_hi.perp_bot_edge - c_inter);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[hi_l].bounds.max_x_nm = zones[hi_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(g_lo.perp_top_edge + c_inter);
                    // Virtual barrier blocking lo_l bumps on right half [cut - half_gap_lo, max_x]
                    zones[lo_l].obstacles.push(BoundsNm {
                        min_x_nm: cut - half_gap_lo,
                        min_y_nm: g_lo.perp_top_edge + obs_clr,
                        max_x_nm: reg.bounds.max_x_nm,
                        max_y_nm: reg.bounds.max_y_nm,
                    });
                    // Virtual barrier blocking hi_l bumps on left half [min_x, cut + half_gap_hi]
                    zones[hi_l].obstacles.push(BoundsNm {
                        min_x_nm: reg.bounds.min_x_nm,
                        min_y_nm: reg.bounds.min_y_nm,
                        max_x_nm: cut + half_gap_hi,
                        max_y_nm: g_hi.perp_bot_edge - obs_clr,
                    });
                } else {
                    zones[lo_l].bounds.min_y_nm = zones[lo_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(g_hi.perp_bot_edge - c_inter);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[hi_l].bounds.max_y_nm = zones[hi_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(g_lo.perp_top_edge + c_inter);
                    zones[lo_l].obstacles.push(BoundsNm {
                        min_x_nm: g_lo.perp_top_edge + obs_clr,
                        min_y_nm: cut - half_gap_lo,
                        max_x_nm: reg.bounds.max_x_nm,
                        max_y_nm: reg.bounds.max_y_nm,
                    });
                    zones[hi_l].obstacles.push(BoundsNm {
                        min_x_nm: reg.bounds.min_x_nm,
                        min_y_nm: reg.bounds.min_y_nm,
                        max_x_nm: g_hi.perp_bot_edge - obs_clr,
                        max_y_nm: cut + half_gap_hi,
                    });
                }
                zones[lo_l].obstacles.extend_from_slice(&reg.static_obstacles);
                zones[hi_l].obstacles.extend_from_slice(&reg.static_obstacles);
                CavitySplitMode::LongitudinalXFence {
                    cut_x_nm: cut,
                    guard_nm: c_inter,
                }
            }
        };

        allocations.push(RegionAllocation {
            region_id: reg.region_id,
            capacity_fs: caps_fs[i],
            allocated_by_lane_fs: flows.clone(),
            split_mode,
        });
    }

    Ok(SlotBudgetPlan {
        target_delay_fs,
        tol_fs,
        peak_utilization_permille: peak_util,
        allocations,
        exclusive_zones: zones,
        required_ext_nm,
    })
}

/// Independent defense-in-depth `2×nm` spatial check across all tuned lanes in the group.
pub fn verify_group_copper_2x(
    lanes: &[TunedBusLaneOutput],
    req: &BusDelayTuneRequest,
) -> Result<(), TuneRejectV2> {
    if lanes.len() != req.lanes.len() {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
            "output lane count mismatch".into(),
        )));
    }
    let mut per_lane_traces: Vec<Vec<TracePrimitive>> = Vec::with_capacity(lanes.len());
    for (idx, out) in lanes.iter().enumerate() {
        let spec = &req.lanes[idx];
        let tag = format!("__GROUP_LANE_{idx}");
        let mut trs = polyline_to_traces(&out.pos_points, &tag, spec.tune_layer, spec.width_nm);
        if let Some(ref neg) = out.neg_points {
            trs.extend(polyline_to_traces(neg, &tag, spec.tune_layer, spec.width_nm));
        }
        per_lane_traces.push(trs);
    }

    for i in 0..per_lane_traces.len() {
        for j in (i + 1)..per_lane_traces.len() {
            if req.lanes[i].tune_layer != req.lanes[j].tune_layer {
                continue;
            }
            for ta in &per_lane_traces[i] {
                for tb in &per_lane_traces[j] {
                    if let Some((_, center_dist_nm, _)) =
                        check_segment_pair_violation_2x(ta, tb, req.inter_lane_clearance_nm)
                    {
                        let min_gap_nm =
                            (center_dist_nm - (ta.width_nm + tb.width_nm) / 2).max(0);
                        return Err(TuneRejectV2::CrossLaneClearanceViolation {
                            lane_a: req.lanes[i].lane_id.clone(),
                            lane_b: req.lanes[j].lane_id.clone(),
                            min_gap_nm,
                            required_gap_nm: req.inter_lane_clearance_nm,
                        });
                    }
                }
            }
        }
    }
    Ok(())
}

/// Stage 2: Execute per-lane obstacle-aware tuning inside exclusive zones + final cross-lane 2×nm verification.
pub fn tune_bus_delay_group(req: &BusDelayTuneRequest) -> Result<BusDelayTuneResult, TuneRejectV2> {
    let slot_plan = plan_bus_slot_budgets(req)?;
    let target_fs = slot_plan.target_delay_fs;
    let tol_fs = slot_plan.tol_fs;
    let max_cands = req.max_candidates_per_lane.max(2000);
    let mut outputs = Vec::with_capacity(req.lanes.len());

    for (j, lane) in req.lanes.iter().enumerate() {
        let entry = req
            .stackup
            .layers
            .get(&lane.tune_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(lane.tune_layer))?;
        let zone = &slot_plan.exclusive_zones[j];
        let rate_mid = i128::from((entry.delay_lo_fs_per_mm + entry.delay_hi_fs_per_mm) / 2).max(1);
        let rate_hi = i128::from(entry.delay_hi_fs_per_mm.max(1));

        match &lane.kind {
            BusLaneTuneKind::Single {
                net,
                start,
                end,
                fixed_runs,
                fixed_vias,
            } => {
                let fixed_delay = compute_route_delay_fs(fixed_runs, fixed_vias, &req.stackup)?;
                let fixed_mid = (fixed_delay.lo_fs + fixed_delay.hi_fs) / 2;
                let fixed_half_err = (fixed_delay.hi_fs - fixed_delay.lo_fs + 1) / 2;
                let need_span_fs = (target_fs - fixed_mid).max(0);
                let target_span_nm = ((need_span_fs * 1_000_000) / rate_mid) as i64;
                let eff_tol_fs = (tol_fs - fixed_half_err).max(0);
                let tol_span_nm = ((eff_tol_fs * 1_000_000) / rate_hi) as i64;

                let res = tune_single_span(&SingleTuneRequest {
                    net: net.clone(),
                    start: *start,
                    end: *end,
                    fixed_tail_len_nm: 0,
                    target_len_nm: target_span_nm,
                    tol_nm: tol_span_nm,
                    zone: zone.clone(),
                    max_candidates: max_cands,
                })
                .map_err(TuneRejectV2::Base)?;

                let (sl, sh) = polyline_length_bounds_nm(&res.points);
                let mut all_runs = Vec::with_capacity(fixed_runs.len() + 1);
                all_runs.push(FixedCopperRun {
                    layer: lane.tune_layer,
                    len_lo_nm: sl,
                    len_hi_nm: sh,
                });
                all_runs.extend_from_slice(fixed_runs);
                let achieved = compute_route_delay_fs(&all_runs, fixed_vias, &req.stackup)?;
                if achieved.lo_fs < target_fs - tol_fs || achieved.hi_fs > target_fs + tol_fs {
                    return Err(TuneRejectV2::Base(TuneReject::NoFit));
                }
                outputs.push(TunedBusLaneOutput {
                    lane_id: lane.lane_id.clone(),
                    pos_points: res.points,
                    neg_points: None,
                    achieved_delay: achieved,
                    bumps_placed: res.bumps_placed,
                    diff_audit: None,
                });
            }
            BusLaneTuneKind::DiffPair {
                pair_name,
                pos_net,
                neg_net,
                pos_start,
                pos_end,
                neg_start,
                neg_end,
                pos_fixed_runs,
                neg_fixed_runs,
                pos_fixed_vias,
                neg_fixed_vias,
                max_intra_skew_fs,
                min_edge_gap_mm,
                max_edge_gap_mm,
                min_parallel_ratio,
                max_uncoupled_span_mm,
            } => {
                let p_fix = compute_route_delay_fs(pos_fixed_runs, pos_fixed_vias, &req.stackup)?;
                let n_fix = compute_route_delay_fs(neg_fixed_runs, neg_fixed_vias, &req.stackup)?;
                let intra_skew = (p_fix.hi_fs - n_fix.lo_fs)
                    .abs()
                    .max((n_fix.hi_fs - p_fix.lo_fs).abs());
                if intra_skew > *max_intra_skew_fs {
                    return Err(TuneRejectV2::IntraPairSkewExceeded {
                        lane_id: lane.lane_id.clone(),
                        skew_fs: intra_skew,
                        max_skew_fs: *max_intra_skew_fs,
                    });
                }

                let p_fix_eq_nm = (((p_fix.lo_fs + p_fix.hi_fs) / 2) * 1_000_000 / rate_mid) as i64;
                let n_fix_eq_nm = (((n_fix.lo_fs + n_fix.hi_fs) / 2) * 1_000_000 / rate_mid) as i64;
                let target_eq_nm = ((target_fs * 1_000_000) / rate_mid) as i64;
                let tol_eq_nm = ((tol_fs * 1_000_000) / rate_hi) as i64;
                let max_skew_mm = ((*max_intra_skew_fs as f64) / (rate_mid as f64)).max(0.01);

                let res = tune_diff_pair_span(&DiffTuneRequest {
                    pair_name: pair_name.clone(),
                    pos_net: pos_net.clone(),
                    neg_net: neg_net.clone(),
                    pos_start: *pos_start,
                    pos_end: *pos_end,
                    neg_start: *neg_start,
                    neg_end: *neg_end,
                    pos_fixed_tail_nm: p_fix_eq_nm,
                    neg_fixed_tail_nm: n_fix_eq_nm,
                    target_len_nm: target_eq_nm,
                    tol_nm: tol_eq_nm,
                    max_skew_mm,
                    min_edge_gap_mm: *min_edge_gap_mm,
                    max_edge_gap_mm: *max_edge_gap_mm,
                    min_parallel_ratio: *min_parallel_ratio,
                    max_uncoupled_span_mm: *max_uncoupled_span_mm,
                    zone: zone.clone(),
                    max_candidates: max_cands,
                })
                .map_err(TuneRejectV2::Base)?;

                let (pl, ph) = polyline_length_bounds_nm(&res.pos_points);
                let (nl, nh) = polyline_length_bounds_nm(&res.neg_points);
                let mut pr = Vec::with_capacity(pos_fixed_runs.len() + 1);
                pr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: pl, len_hi_nm: ph });
                pr.extend_from_slice(pos_fixed_runs);
                let mut nr = Vec::with_capacity(neg_fixed_runs.len() + 1);
                nr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: nl, len_hi_nm: nh });
                nr.extend_from_slice(neg_fixed_runs);
                let pd = compute_route_delay_fs(&pr, pos_fixed_vias, &req.stackup)?;
                let nd = compute_route_delay_fs(&nr, neg_fixed_vias, &req.stackup)?;

                let final_intra = (pd.hi_fs - nd.lo_fs).abs().max((nd.hi_fs - pd.lo_fs).abs());
                if final_intra > *max_intra_skew_fs {
                    return Err(TuneRejectV2::IntraPairSkewExceeded {
                        lane_id: lane.lane_id.clone(),
                        skew_fs: final_intra,
                        max_skew_fs: *max_intra_skew_fs,
                    });
                }
                let achieved = DelayBoundsFs {
                    lo_fs: pd.lo_fs.min(nd.lo_fs),
                    hi_fs: pd.hi_fs.max(nd.hi_fs),
                };
                if achieved.lo_fs < target_fs - tol_fs || achieved.hi_fs > target_fs + tol_fs {
                    return Err(TuneRejectV2::Base(TuneReject::NoFit));
                }
                outputs.push(TunedBusLaneOutput {
                    lane_id: lane.lane_id.clone(),
                    pos_points: res.pos_points,
                    neg_points: Some(res.neg_points),
                    achieved_delay: achieved,
                    bumps_placed: res.bumps_placed,
                    diff_audit: Some(res.after_audit),
                });
            }
        }
    }

    verify_group_copper_2x(&outputs, req)?;
    let min_lo = outputs.iter().map(|o| o.achieved_delay.lo_fs).min().unwrap_or(0);
    let max_hi = outputs.iter().map(|o| o.achieved_delay.hi_fs).max().unwrap_or(0);
    Ok(BusDelayTuneResult {
        slot_plan,
        lanes: outputs,
        max_group_skew_fs: (max_hi - min_lo).max(0),
    })
}

// --- Pure `std` Integer MSDTW Differential Pair Centerline Matching (Fang–Guo Alg. 3, Eq. 17-18) ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MsdtwCenterlineResult {
    /// Matched `(pos_idx, neg_idx)` node pairs that survived multi-scale `dx^2 + dy^2 <= 2 * r^2` filtering.
    pub matched_pairs: Vec<(usize, usize)>,
    /// Integer centerline midpoints computed from matched connected components (Eq. 18).
    pub centerline_pts: Vec<PointNm>,
    /// Unmatched outlier node indices on `(pos_outliers, neg_outliers)`.
    pub outlier_indices: (Vec<usize>, Vec<usize>),
}

/// Pure-integer Multi-Scale Dynamic Time Warping (MSDTW) for decoupled differential pairs.
/// Zero floating point: distance uses `isqrt_floor_u128` and outlier rejection uses exact
/// `dx^2 + dy^2 > 2 * r^2` in `i128` across ascending DRA spacing rules `dra_rules_nm`.
pub fn msdtw_match_diff_pair_centerline(
    pos_pts: &[PointNm],
    neg_pts: &[PointNm],
    dra_rules_nm: &[i64],
) -> MsdtwCenterlineResult {
    let n = pos_pts.len();
    let m = neg_pts.len();
    if n == 0 || m == 0 {
        return MsdtwCenterlineResult {
            matched_pairs: vec![],
            centerline_pts: vec![],
            outlier_indices: ((0..n).collect(), (0..m).collect()),
        };
    }
    let mut rules: Vec<i64> = dra_rules_nm.iter().copied().filter(|&r| r > 0).collect();
    rules.sort_unstable();
    rules.dedup();
    if rules.is_empty() {
        rules.push(i64::MAX / 4);
    }

    let mut matched = vec![false; n];
    let mut matched_neg = vec![false; m];
    let mut pairs: Vec<(usize, usize)> = Vec::new();

    fn run_dtw_subrange(
        pos: &[PointNm],
        neg: &[PointNm],
        p_lo: usize,
        p_hi: usize,
        n_lo: usize,
        n_hi: usize,
        rule_r: i64,
    ) -> Vec<(usize, usize)> {
        let pn = p_hi - p_lo;
        let nn = n_hi - n_lo;
        if pn == 0 || nn == 0 {
            return vec![];
        }
        let inf = u128::MAX / 4;
        let mut dp = vec![vec![inf; nn + 1]; pn + 1];
        dp[0][0] = 0;
        let dist_sq = |a: PointNm, b: PointNm| -> u128 {
            let dx = (i128::from(a.x_nm) - i128::from(b.x_nm)).unsigned_abs();
            let dy = (i128::from(a.y_nm) - i128::from(b.y_nm)).unsigned_abs();
            dx * dx + dy * dy
        };
        for i in 1..=pn {
            for j in 1..=nn {
                let d = isqrt_floor_u128(dist_sq(pos[p_lo + i - 1], neg[n_lo + j - 1]));
                let best_prev = dp[i - 1][j].min(dp[i][j - 1]).min(dp[i - 1][j - 1]);
                dp[i][j] = best_prev.saturating_add(d);
            }
        }
        // Backtrack optimal alignment path
        let mut path = Vec::new();
        let mut i = pn;
        let mut j = nn;
        while i > 0 && j > 0 {
            path.push((p_lo + i - 1, n_lo + j - 1));
            if i == 1 && j == 1 {
                break;
            }
            let c_diag = if i > 1 && j > 1 { dp[i - 1][j - 1] } else { inf };
            let c_up = if i > 1 { dp[i - 1][j] } else { inf };
            let c_left = if j > 1 { dp[i][j - 1] } else { inf };
            if c_diag <= c_up && c_diag <= c_left {
                i -= 1;
                j -= 1;
            } else if c_up <= c_left {
                i -= 1;
            } else {
                j -= 1;
            }
        }
        path.reverse();

        // Pure-integer outlier filter: keep iff dx^2 + dy^2 <= 2 * r^2
        let r_u128 = rule_r as u128;
        let thresh_sq = r_u128.saturating_mul(r_u128).saturating_mul(2);
        path.into_iter()
            .filter(|&(pi, ni)| dist_sq(pos[pi], neg[ni]) <= thresh_sq)
            .collect()
    }

    // Progressive multi-scale matching across ascending DRA spacing thresholds
    let mut spans: Vec<(usize, usize, usize, usize)> = vec![(0, n, 0, m)];
    for &r in &rules {
        let mut next_spans = Vec::new();
        for (p_lo, p_hi, n_lo, n_hi) in spans {
            let local = run_dtw_subrange(pos_pts, neg_pts, p_lo, p_hi, n_lo, n_hi, r);
            if local.is_empty() {
                next_spans.push((p_lo, p_hi, n_lo, n_hi));
                continue;
            }
            let mut prev_p = p_lo;
            let mut prev_n = n_lo;
            for &(pi, ni) in &local {
                if pi > prev_p && ni > prev_n {
                    next_spans.push((prev_p, pi, prev_n, ni));
                }
                matched[pi] = true;
                matched_neg[ni] = true;
                pairs.push((pi, ni));
                prev_p = pi + 1;
                prev_n = ni + 1;
            }
            if prev_p < p_hi && prev_n < n_hi {
                next_spans.push((prev_p, p_hi, prev_n, n_hi));
            }
        }
        spans = next_spans;
        if spans.is_empty() {
            break;
        }
    }

    pairs.sort_unstable();
    pairs.dedup();

    // Eq. (18): merge contiguous same-pos/same-neg connected components into integer midpoints
    let mut centerline = Vec::new();
    let mut idx = 0usize;
    while idx < pairs.len() {
        let mut end = idx + 1;
        while end < pairs.len()
            && (pairs[end].0 == pairs[end - 1].0 || pairs[end].1 == pairs[end - 1].1)
        {
            end += 1;
        }
        let mut sx: i128 = 0;
        let mut sy: i128 = 0;
        let cnt = (end - idx) as i128;
        for &(pi, ni) in &pairs[idx..end] {
            sx += i128::from(pos_pts[pi].x_nm) + i128::from(neg_pts[ni].x_nm);
            sy += i128::from(pos_pts[pi].y_nm) + i128::from(neg_pts[ni].y_nm);
        }
        centerline.push(PointNm {
            x_nm: (sx / (2 * cnt)) as i64,
            y_nm: (sy / (2 * cnt)) as i64,
        });
        idx = end;
    }

    let pos_out = (0..n).filter(|&i| !matched[i]).collect();
    let neg_out = (0..m).filter(|&j| !matched_neg[j]).collect();
    MsdtwCenterlineResult {
        matched_pairs: pairs,
        centerline_pts: dedup_polyline(centerline),
        outlier_indices: (pos_out, neg_out),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn default_zone(obstacles: Vec<BoundsNm>) -> TuningZone {
        TuningZone {
            bounds: BoundsNm {
                min_x_nm: 0,
                min_y_nm: -6_000_000,
                max_x_nm: 12_000_000,
                max_y_nm: 6_000_000,
            },
            layer: 1,
            ref_plane_id: 2,
            width_nm: 200_000,
            self_gap_nm: 200_000,
            obstacle_clearance_nm: 150_000,
            miter_nm: 150_000,
            step_nm: 250_000,
            height_step_nm: 100_000,
            obstacles,
        }
    }

    #[test]
    fn single_net_serpentine_hits_target_band_cleanly() {
        let req = SingleTuneRequest {
            net: "CLK".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            end: PointNm { x_nm: 11_000_000, y_nm: 0 }, // 10mm base
            fixed_tail_len_nm: 0,
            target_len_nm: 14_000_000, // need +4.0mm
            tol_nm: 150_000,
            zone: default_zone(vec![]),
            max_candidates: 4000,
        };
        let res = tune_single_span(&req).expect("should find legal serpentine");
        assert!(res.bumps_placed >= 1);
        assert!(res.total_len_lo_nm >= 13_850_000 && res.total_len_hi_nm <= 14_150_000);
        assert!(verify_polyline_geometry_2x(&res.points, &req.zone).is_ok());
    }

    #[test]
    fn non_monotonic_island_cavity_vaults_around_blocking_island() {
        // Place an isolated island obstacle centered at x=[4.5..7.5mm], y=[1.0..2.0mm], plus block bottom side (-y)!
        // A bump of medium height h=1.5mm collides with the island; a taller bump h=3.2mm + wider span vaults cleanly around it!
        let island = BoundsNm {
            min_x_nm: 4_800_000,
            min_y_nm: 1_000_000,
            max_x_nm: 7_200_000,
            max_y_nm: 2_000_000,
        };
        let bottom_wall = BoundsNm {
            min_x_nm: 0,
            min_y_nm: -6_000_000,
            max_x_nm: 12_000_000,
            max_y_nm: -400_000,
        };
        let req = SingleTuneRequest {
            net: "DQ0".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            end: PointNm { x_nm: 11_000_000, y_nm: 0 }, // 10mm base
            fixed_tail_len_nm: 0,
            target_len_nm: 16_000_000, // needs ~3.2mm bump vaulting above y=2.0mm island!
            tol_nm: 250_000,
            zone: default_zone(vec![island, bottom_wall]),
            max_candidates: 12_000,
        };
        let res = tune_single_span(&req).expect("non-monotonic scan MUST vault around isolated island!");
        assert!(verify_polyline_geometry_2x(&res.points, &req.zone).is_ok());
        assert!(res.points.iter().any(|p| p.y_nm > 2_200_000));
    }

    #[test]
    fn self_pinch_verifier_catches_tight_u_fold_and_accepts_legal_miter() {
        let z = default_zone(vec![]);
        // Tight U-turn with 250um centerline spacing (< 200um width + 200um self_gap = 400um required!) -> MUST reject!
        let pinched = vec![
            PointNm { x_nm: 1_000_000, y_nm: 0 },
            PointNm { x_nm: 4_000_000, y_nm: 0 },
            PointNm { x_nm: 4_000_000, y_nm: 2_000_000 },
            PointNm { x_nm: 4_250_000, y_nm: 2_000_000 },
            PointNm { x_nm: 4_250_000, y_nm: 0 },
            PointNm { x_nm: 10_000_000, y_nm: 0 },
        ];
        assert_eq!(verify_polyline_geometry_2x(&pinched, &z), Err(TuneReject::SelfPinchViolation));

        // Legal 45-degree mitered bump -> MUST pass!
        let legal = build_horizontal_single_bump(1_000_000, 11_000_000, 0, 4_000_000, 6_000_000, 2_000_000, 1, 150_000).unwrap();
        assert!(verify_polyline_geometry_2x(&legal, &z).is_ok());
    }

    #[test]
    fn diff_pair_concentric_miter_matches_target_with_zero_skew_and_high_coupling() {
        // Two coupled 10mm tracks at y=0 and y=0.4mm (edge gap = 0.2mm, width = 0.2mm).
        // Tune both synchronously to 13.6mm (±0.15mm) -> concentric 45° miters keep ΔL == 0 and coupling >= 0.90!
        let req = DiffTuneRequest {
            pair_name: "USB_DP_DM".into(),
            pos_net: "USB_P".into(),
            neg_net: "USB_N".into(),
            pos_start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            pos_end: PointNm { x_nm: 11_000_000, y_nm: 0 },
            neg_start: PointNm { x_nm: 1_000_000, y_nm: 400_000 },
            neg_end: PointNm { x_nm: 11_000_000, y_nm: 400_000 },
            pos_fixed_tail_nm: 0,
            neg_fixed_tail_nm: 0,
            target_len_nm: 13_600_000,
            tol_nm: 150_000,
            max_skew_mm: 0.05,
            min_edge_gap_mm: 0.15,
            max_edge_gap_mm: 0.25,
            min_parallel_ratio: 0.90,
            max_uncoupled_span_mm: Some(1.0),
            zone: default_zone(vec![]),
            max_candidates: 6000,
        };
        let res = tune_diff_pair_span(&req).expect("concentric miter diff pair tuning MUST succeed!");
        assert!(res.after_audit.commit_ready);
        assert!(res.after_audit.delta_len_mm < 0.005, "concentric miters must yield ~0 skew, got {}", res.after_audit.delta_len_mm);
        assert!(res.after_audit.parallel_ratio >= 0.90, "expected >=0.90 coupling, got {}", res.after_audit.parallel_ratio);
        assert!(res.pos_len_bounds_nm.0 >= 13_450_000 && res.pos_len_bounds_nm.1 <= 13_750_000);
        assert!(res.neg_len_bounds_nm.0 >= 13_450_000 && res.neg_len_bounds_nm.1 <= 13_750_000);
    }

    #[test]
    fn over_target_and_blocked_zone_fail_closed_atomically() {
        // 1) Already over target
        let over = SingleTuneRequest {
            net: "N1".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            end: PointNm { x_nm: 11_000_000, y_nm: 0 },
            fixed_tail_len_nm: 0,
            target_len_nm: 8_000_000,
            tol_nm: 100_000,
            zone: default_zone(vec![]),
            max_candidates: 1000,
        };
        assert_eq!(tune_single_span(&over).unwrap_err(), TuneReject::AlreadyOverTarget);

        // 2) Both sides completely walled off -> NoFit
        let walls = vec![
            BoundsNm { min_x_nm: 0, min_y_nm: 300_000, max_x_nm: 12_000_000, max_y_nm: 6_000_000 },
            BoundsNm { min_x_nm: 0, min_y_nm: -6_000_000, max_x_nm: 12_000_000, max_y_nm: -300_000 },
        ];
        let blocked = SingleTuneRequest {
            net: "N2".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            end: PointNm { x_nm: 11_000_000, y_nm: 0 },
            fixed_tail_len_nm: 0,
            target_len_nm: 14_000_000,
            tol_nm: 100_000,
            zone: default_zone(walls),
            max_candidates: 20_000,
        };
        assert_eq!(tune_single_span(&blocked).unwrap_err(), TuneReject::NoFit);
    }

    #[test]
    fn opposite_side_split_cavities_succeed_instead_of_false_nofit() {
        // Exact Wave-4 Stream 5 counterexample: upper cavity open only at x=[2.4, 3.7] mm,
        // lower cavity open only at x=[7.4, 8.7] mm; target 15.297056 +/- 0.005 mm.
        let obstacles = vec![
            BoundsNm { min_x_nm: 0, min_y_nm: 400_000, max_x_nm: 2_400_000, max_y_nm: 2_000_000 },
            BoundsNm { min_x_nm: 3_700_000, min_y_nm: 400_000, max_x_nm: 12_000_000, max_y_nm: 2_000_000 },
            BoundsNm { min_x_nm: 0, min_y_nm: -2_000_000, max_x_nm: 7_400_000, max_y_nm: -400_000 },
            BoundsNm { min_x_nm: 8_700_000, min_y_nm: -2_000_000, max_x_nm: 12_000_000, max_y_nm: -400_000 },
        ];
        let zone = TuningZone {
            bounds: BoundsNm { min_x_nm: 0, min_y_nm: -2_000_000, max_x_nm: 12_000_000, max_y_nm: 2_000_000 },
            layer: 1,
            ref_plane_id: 2,
            width_nm: 200_000,
            self_gap_nm: 200_000,
            obstacle_clearance_nm: 150_000,
            miter_nm: 150_000,
            step_nm: 250_000,
            height_step_nm: 100_000,
            obstacles,
        };
        let req = SingleTuneRequest {
            net: "SPLIT_CAV".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            end: PointNm { x_nm: 11_000_000, y_nm: 0 },
            fixed_tail_len_nm: 0,
            target_len_nm: 15_297_056,
            tol_nm: 5_000,
            zone: zone.clone(),
            max_candidates: 50_000,
        };
        let res = tune_single_span(&req).expect("opposite-side split cavities MUST find legal dual-U solution!");
        assert_eq!(res.bumps_placed, 2);
        assert!(res.total_len_lo_nm >= 15_292_056 && res.total_len_hi_nm <= 15_302_056);
        assert!(res.points.iter().any(|p| p.y_nm > 1_000_000), "must use upper cavity");
        assert!(res.points.iter().any(|p| p.y_nm < -1_000_000), "must use lower cavity");
        assert!(verify_polyline_geometry_2x(&res.points, &zone).is_ok());
    }

    fn fr4_4layer_stackup() -> LayerStackupTiming {
        // 4-layer FR-4 calibrated timing table matching kitty.md §4.1 & §5.5:
        // L1/L4 outer microstrip = 5_873 fs/mm; L2/L3 inner stripline = 6_836 fs/mm;
        // L1->L2 z_span = 800_000 nm @ 9_500 fs/mm + 6_250 fs pad cap = 13_850 fs per via.
        let mut layers = BTreeMap::new();
        for &(id, kind, slow, z) in &[
            (1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0i64),
            (2, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 800_000),
            (3, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_200_000),
            (4, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000),
        ] {
            layers.insert(
                id,
                LayerTimingEntry {
                    layer_id: id,
                    kind,
                    delay_lo_fs_per_mm: slow,
                    delay_hi_fs_per_mm: slow,
                    z_elevation_nm: z,
                },
            );
        }
        LayerStackupTiming {
            layers,
            via_model: ViaDelayModel::default(),
        }
    }

    fn build_three_lane_blocked_top_request(
        stackup: LayerStackupTiming,
        target_fs: i128,
        tol_fs: i128,
    ) -> BusDelayTuneRequest {
        let mk_lane = |id: &str, y: i64| BusTuneLaneSpec {
            lane_id: id.into(),
            tune_layer: 1,
            ref_plane_id: 2,
            width_nm: 200_000,
            self_gap_nm: 200_000,
            miter_nm: 150_000,
            step_nm: 250_000,
            height_step_nm: 100_000,
            kind: BusLaneTuneKind::Single {
                net: id.into(),
                start: PointNm { x_nm: 1_000_000, y_nm: y },
                end: PointNm { x_nm: 11_000_000, y_nm: y },
                fixed_runs: vec![],
                fixed_vias: vec![],
            },
        };
        BusDelayTuneRequest {
            group_name: "DDR3_BYTE0".into(),
            stackup,
            target: TargetDelaySpec::ExplicitFs { target_fs, tol_fs },
            inter_lane_clearance_nm: 200_000,
            obstacle_clearance_nm: 150_000,
            lanes: vec![
                mk_lane("DQ0", 0),
                mk_lane("DQ1", 1_400_000),
                mk_lane("DQ2", 2_800_000),
            ],
            regions: vec![
                SharedCavityRegion {
                    region_id: 0,
                    layer: 1,
                    bounds: BoundsNm { min_x_nm: 0, min_y_nm: -1_400_000, max_x_nm: 12_000_000, max_y_nm: 0 },
                    static_obstacles: vec![],
                    neighbor_lanes: vec![0],
                },
                SharedCavityRegion {
                    region_id: 1,
                    layer: 1,
                    bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 12_000_000, max_y_nm: 1_400_000 },
                    static_obstacles: vec![],
                    neighbor_lanes: vec![0, 1],
                },
                SharedCavityRegion {
                    region_id: 2,
                    layer: 1,
                    bounds: BoundsNm { min_x_nm: 0, min_y_nm: 1_400_000, max_x_nm: 12_000_000, max_y_nm: 2_800_000 },
                    static_obstacles: vec![],
                    neighbor_lanes: vec![1, 2],
                },
                SharedCavityRegion {
                    region_id: 3,
                    layer: 1,
                    bounds: BoundsNm { min_x_nm: 0, min_y_nm: 2_800_000, max_x_nm: 12_000_000, max_y_nm: 4_200_000 },
                    static_obstacles: vec![BoundsNm {
                        min_x_nm: 0,
                        min_y_nm: 3_100_000,
                        max_x_nm: 12_000_000,
                        max_y_nm: 5_000_000,
                    }],
                    neighbor_lanes: vec![2],
                },
            ],
            max_candidates_per_lane: 8_000,
        }
    }

    fn build_microstrip_vs_stripline_request(stackup: LayerStackupTiming) -> BusDelayTuneRequest {
        // DQ_MICRO: 10mm tunable span on L1 + 20mm fixed L1 = 30mm microstrip (176,190 fs)
        // DQ_STRIP: 10mm tunable span on L1 + 20mm fixed L2 stripline + 2 vias (L1->L2, L2->L1) = 223,150 fs
        let dq_micro = BusTuneLaneSpec {
            lane_id: "DQ_MICRO".into(),
            tune_layer: 1,
            ref_plane_id: 2,
            width_nm: 200_000,
            self_gap_nm: 200_000,
            miter_nm: 150_000,
            step_nm: 250_000,
            height_step_nm: 100_000,
            kind: BusLaneTuneKind::Single {
                net: "DQ_MICRO".into(),
                start: PointNm { x_nm: 1_000_000, y_nm: 0 },
                end: PointNm { x_nm: 11_000_000, y_nm: 0 },
                fixed_runs: vec![FixedCopperRun {
                    layer: 1,
                    len_lo_nm: 20_000_000,
                    len_hi_nm: 20_000_000,
                }],
                fixed_vias: vec![],
            },
        };
        let dq_strip = BusTuneLaneSpec {
            lane_id: "DQ_STRIP".into(),
            tune_layer: 1,
            ref_plane_id: 2,
            width_nm: 200_000,
            self_gap_nm: 200_000,
            miter_nm: 150_000,
            step_nm: 250_000,
            height_step_nm: 100_000,
            kind: BusLaneTuneKind::Single {
                net: "DQ_STRIP".into(),
                start: PointNm { x_nm: 1_000_000, y_nm: 3_000_000 },
                end: PointNm { x_nm: 11_000_000, y_nm: 3_000_000 },
                fixed_runs: vec![FixedCopperRun {
                    layer: 2,
                    len_lo_nm: 20_000_000,
                    len_hi_nm: 20_000_000,
                }],
                fixed_vias: vec![
                    FixedViaTransition { from_layer: 1, to_layer: 2, unused_stub_nm: 0 },
                    FixedViaTransition { from_layer: 2, to_layer: 1, unused_stub_nm: 0 },
                ],
            },
        };
        BusDelayTuneRequest {
            group_name: "CROSS_LAYER_SKEW".into(),
            stackup,
            target: TargetDelaySpec::AutoSlowestLane { headroom_fs: 0, tol_fs: 1_500 },
            inter_lane_clearance_nm: 200_000,
            obstacle_clearance_nm: 150_000,
            lanes: vec![dq_micro, dq_strip],
            regions: vec![SharedCavityRegion {
                region_id: 0,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: -2_000_000, max_x_nm: 12_000_000, max_y_nm: 0 },
                static_obstacles: vec![],
                neighbor_lanes: vec![0],
            }],
            max_candidates_per_lane: 8_000,
        }
    }

    #[test]
    fn golden_5_collaborative_slot_budget_and_cross_layer_delay_compensation() {
        // 5A: 3-lane greedy-starvation counterexample solved by Max-Flow slot partitioning
        let stackup = fr4_4layer_stackup();
        let req_5a = build_three_lane_blocked_top_request(stackup.clone(), 107_130, 1_000);
        let res_5a = tune_bus_delay_group(&req_5a).expect("Max-Flow slot partitioning MUST rescue DQ2");
        assert_eq!(res_5a.lanes.len(), 3);
        for l in &res_5a.lanes {
            assert_eq!(l.bumps_placed, 5, "lane {} bumps", l.lane_id);
            assert!(
                l.achieved_delay.lo_fs >= 106_130 && l.achieved_delay.hi_fs <= 108_130,
                "lane {} delay {:?}",
                l.lane_id,
                l.achieved_delay
            );
        }
        assert!(res_5a.max_group_skew_fs <= 2_000);
        assert!(verify_group_copper_2x(&res_5a.lanes, &req_5a).is_ok());

        // 5B: 30mm microstrip vs (10mm microstrip + 20mm stripline + 2 vias) -> 46.960 ps hidden skew
        let req_5b = build_microstrip_vs_stripline_request(stackup);
        let plan_5b = plan_bus_slot_budgets(&req_5b).expect("delay compensation plan MUST succeed");
        assert_eq!(plan_5b.target_delay_fs, 223_150);
        assert!(
            (plan_5b.required_ext_nm[0] - 7_995_913).abs() <= 2_000,
            "got required_ext_nm={}",
            plan_5b.required_ext_nm[0]
        );
        assert_eq!(plan_5b.required_ext_nm[1], 0);

        // Fail-closed on unknown layer 99
        let mut bad = req_5b;
        if let BusLaneTuneKind::Single { ref mut fixed_runs, .. } = bad.lanes[0].kind {
            fixed_runs[0].layer = 99;
        }
        assert_eq!(plan_bus_slot_budgets(&bad).unwrap_err(), TuneRejectV2::MissingStackupLayer(99));
    }

    #[test]
    fn golden_6_jlcpcb_stackup_presets_overrides_hall_mincut_fences_and_msdtw() {
        // 1) Pure-integer er_eff_milli -> fs/mm bounds
        assert_eq!(delay_fs_per_mm_bounds_from_er_milli(3_100), (5_873, 5_874));
        assert_eq!(delay_fs_per_mm_bounds_from_er_milli(4_200), (6_836, 6_837));

        // 2) Built-in JLCPCB 2/4/6-layer FR-4 presets + caller override + ViaStubExcessive fail-closed
        let s2 = LayerStackupTiming::jlcpcb_preset(JlcpcbStackupPreset::Fr4TwoLayer16mm);
        assert_eq!(s2.layers.len(), 2);
        assert_eq!(s2.layers[&1].delay_lo_fs_per_mm, 5_873);

        let s4 = LayerStackupTiming::jlcpcb_preset(JlcpcbStackupPreset::Fr4FourLayerJlc04161h7628);
        assert_eq!(s4.layers.len(), 4);
        assert_eq!(s4.layers[&15].delay_lo_fs_per_mm, 6_836);

        let s6 = LayerStackupTiming::jlcpcb_preset(JlcpcbStackupPreset::Fr4SixLayerJlc06161h3313)
            .with_er_override(16, LayerPropagationKind::DualStripline, 3_800, 535_000)
            .with_via_model(ViaDelayModel { max_stub_nm: 381_000, ..ViaDelayModel::default() });
        assert_eq!(s6.layers.len(), 6);
        assert_eq!(s6.layers[&16].delay_lo_fs_per_mm, delay_fs_per_mm_bounds_from_er_milli(3_800).0);
        let stub_err = compute_route_delay_fs(
            &[],
            &[FixedViaTransition { from_layer: 1, to_layer: 15, unused_stub_nm: 600_000 }],
            &s6,
        )
        .unwrap_err();
        assert!(matches!(stub_err, TuneRejectV2::ViaStubExcessive { .. }));

        // 3) Hall Min-Cut infeasibility certificate when total demand exceeds cavity capacity
        let over_req = build_three_lane_blocked_top_request(fr4_4layer_stackup(), 160_000, 1_000);
        match plan_bus_slot_budgets(&over_req).unwrap_err() {
            TuneRejectV2::SlotBudgetInfeasible {
                deficient_lanes,
                saturated_regions,
                total_deficit_fs,
            } => {
                assert!(!deficient_lanes.is_empty());
                assert!(!saturated_regions.is_empty());
                assert!(total_deficit_fs > 0);
            }
            other => panic!("expected SlotBudgetInfeasible, got {other:?}"),
        }

        // 4) Pure-integer MSDTW filters out an uncoupled outlier bump (> sqrt(2)*r) and yields clean centerline
        let pos = vec![
            PointNm { x_nm: 0, y_nm: 0 },
            PointNm { x_nm: 1_000_000, y_nm: 0 },
            PointNm { x_nm: 1_500_000, y_nm: -900_000 }, // decoupled phase jog outlier
            PointNm { x_nm: 2_000_000, y_nm: 0 },
        ];
        let neg = vec![
            PointNm { x_nm: 0, y_nm: 400_000 },
            PointNm { x_nm: 1_000_000, y_nm: 400_000 },
            PointNm { x_nm: 2_000_000, y_nm: 400_000 },
        ];
        let msdtw = msdtw_match_diff_pair_centerline(&pos, &neg, &[450_000]);
        assert_eq!(msdtw.outlier_indices.0, vec![2], "outlier jog at idx 2 MUST be filtered");
        assert_eq!(msdtw.centerline_pts.len(), 3);
        assert_eq!(msdtw.centerline_pts[0], PointNm { x_nm: 0, y_nm: 200_000 });
        assert_eq!(msdtw.centerline_pts[2], PointNm { x_nm: 2_000_000, y_nm: 200_000 });
    }

    #[test]
    fn golden_7_shared_cavity_transverse_y_and_longitudinal_x_fences_and_2x_verifier() {
        let stackup = fr4_4layer_stackup();
        let mk_lane = |id: &str, y: i64| BusTuneLaneSpec {
            lane_id: id.into(),
            tune_layer: 1,
            ref_plane_id: 2,
            width_nm: 200_000,
            self_gap_nm: 200_000,
            miter_nm: 150_000,
            step_nm: 250_000,
            height_step_nm: 100_000,
            kind: BusLaneTuneKind::Single {
                net: id.into(),
                start: PointNm { x_nm: 1_000_000, y_nm: y },
                end: PointNm { x_nm: 11_000_000, y_nm: y },
                fixed_runs: vec![],
                fixed_vias: vec![],
            },
        };

        // Case 1: Mode B (TransverseYFence) — wide single shared cavity between DQ0 (y=0) & DQ1 (y=3.0mm)
        let req_y = BusDelayTuneRequest {
            group_name: "Y_FENCE".into(),
            stackup: stackup.clone(),
            target: TargetDelaySpec::ExplicitFs { target_fs: 75_000, tol_fs: 1_500 },
            inter_lane_clearance_nm: 200_000,
            obstacle_clearance_nm: 150_000,
            lanes: vec![mk_lane("DQ0", 0), mk_lane("DQ1", 3_000_000)],
            regions: vec![SharedCavityRegion {
                region_id: 0,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 12_000_000, max_y_nm: 3_000_000 },
                static_obstacles: vec![],
                neighbor_lanes: vec![0, 1],
            }],
            max_candidates_per_lane: 8_000,
        };
        let res_y = tune_bus_delay_group(&req_y).expect("TransverseYFence MUST solve cleanly");
        assert!(matches!(
            res_y.slot_plan.allocations[0].split_mode,
            CavitySplitMode::TransverseYFence { .. }
        ));
        assert!(res_y.slot_plan.peak_utilization_permille < 1000);
        assert!(verify_group_copper_2x(&res_y.lanes, &req_y).is_ok());

        // Case 2: Mode C (LongitudinalXFence) — narrower shared cavity (y=0..1.2mm -> H_avail=0.8mm < 2*0.4mm+0.2mm)
        let req_x = BusDelayTuneRequest {
            group_name: "X_FENCE".into(),
            stackup,
            target: TargetDelaySpec::ExplicitFs { target_fs: 69_000, tol_fs: 1_500 },
            inter_lane_clearance_nm: 200_000,
            obstacle_clearance_nm: 150_000,
            lanes: vec![mk_lane("DQ0", 0), mk_lane("DQ1", 1_150_000)],
            regions: vec![SharedCavityRegion {
                region_id: 0,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 12_000_000, max_y_nm: 1_150_000 },
                static_obstacles: vec![],
                neighbor_lanes: vec![0, 1],
            }],
            max_candidates_per_lane: 8_000,
        };
        let res_x = tune_bus_delay_group(&req_x).expect("LongitudinalXFence MUST solve cleanly");
        assert!(matches!(
            res_x.slot_plan.allocations[0].split_mode,
            CavitySplitMode::LongitudinalXFence { .. }
        ));
        assert!(verify_group_copper_2x(&res_x.lanes, &req_x).is_ok());

        // Case 3: verify_group_copper_2x MUST catch an injected cross-lane short/violation!
        let mut sabotaged = res_x.lanes.clone();
        sabotaged[0].pos_points = vec![
            PointNm { x_nm: 1_000_000, y_nm: 0 },
            PointNm { x_nm: 5_000_000, y_nm: 1_050_000 },
            PointNm { x_nm: 11_000_000, y_nm: 0 },
        ];
        assert!(matches!(
            verify_group_copper_2x(&sabotaged, &req_x),
            Err(TuneRejectV2::CrossLaneClearanceViolation { .. })
        ));
    }
}
