use super::geometry::{
    dedup_polyline, polyline_length_bounds_nm, polyline_length_mm, polyline_to_traces, swap_xy,
    swap_zone, verify_polyline_geometry_2x,
};
use super::types::{
    DiffTuneRequest, DiffTuneResult, SingleTuneRequest, SingleTuneResult, TuneReject,
};
use crate::pathfinder::check_segment_pair_violation_2x;
use crate::si_pi_audit::{
    audit_diff_pair, DiffPairAuditResult, DiffPairAuditSpec, DiffSegment, Verdict,
};
use crate::PointNm;

/// Build a horizontal single-net 45°-mitered bump polyline (`x_start -> x_end` at `y = y0`).
pub(super) fn build_horizontal_single_bump(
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
