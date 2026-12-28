use std::cmp::Ordering;

use super::geometry::{
    anchor_tier0_edge, box_max_n, box_max_t, box_min_n, box_min_t, boxes_clear, ceil_grid_steps,
    ceil_grid_steps_f64, compare_exact_dist, compute_free_intervals, exact_valid_tangent_range,
    facing_edge, feasible_t_range, floor_grid_steps, floor_grid_steps_f64, is_shorter,
    k_n_from_facing_edge, k_n_from_outer_edge, outer_edge, part_span_n, pt_n, pt_t,
    round_grid_steps_half_nm, round_grid_steps_i128, side_valid_n_range, strict_ceil_grid_steps,
    strict_floor_grid_steps, translate_bounds_checked, within_reach,
};
use super::types::{
    spec_by_side, BoundsNm, Budget, FindOptions, Interval, PartInfo, PlacedPart, Side,
    MAX_NORMAL_LINES, MAX_TIER_STEPS,
};

pub(super) fn compare_candidates(a: &PlacedPart, b: &PlacedPart, parts: &[PartInfo]) -> Ordering {
    let score_diff = a.score - b.score;
    if score_diff.abs() > 1e-6 {
        return if score_diff < 0.0 {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }

    let part_a = &parts[a.part_idx];
    let part_b = &parts[b.part_idx];
    let dist_cmp = compare_exact_dist(
        a.pin_x - part_a.target.x_nm,
        a.pin_y - part_a.target.y_nm,
        b.pin_x - part_b.target.x_nm,
        b.pin_y - part_b.target.y_nm,
    );
    if dist_cmp != Ordering::Equal {
        return dist_cmp;
    }

    let tier_cmp = a.tier_offset.cmp(&b.tier_offset);
    if tier_cmp != Ordering::Equal {
        return tier_cmp;
    }

    let spec_a = spec_by_side(a.side);
    let spec_b = spec_by_side(b.side);
    let a_pin_t = if spec_a.horizontal_normal {
        a.pin_y
    } else {
        a.pin_x
    };
    let b_pin_t = if spec_b.horizontal_normal {
        b.pin_y
    } else {
        b.pin_x
    };
    let a_tan_err = (i128::from(a_pin_t) - i128::from(pt_t(part_a.target, spec_a))).abs();
    let b_tan_err = (i128::from(b_pin_t) - i128::from(pt_t(part_b.target, spec_b))).abs();
    let tan_cmp = a_tan_err.cmp(&b_tan_err);
    if tan_cmp != Ordering::Equal {
        return tan_cmp;
    }

    spec_a
        .index
        .cmp(&spec_b.index)
        .then_with(|| a.bounds.min_x_nm.cmp(&b.bounds.min_x_nm))
        .then_with(|| a.bounds.min_y_nm.cmp(&b.bounds.min_y_nm))
        .then_with(|| a.kx.cmp(&b.kx))
        .then_with(|| a.ky.cmp(&b.ky))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn find_best_on_side(
    part_idx: usize,
    parts: &[PartInfo],
    side: Side,
    usable: BoundsNm,
    anchor: BoundsNm,
    placed: &[PlacedPart],
    side_placed: &[PlacedPart],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    budget: &mut Budget,
    options: FindOptions,
) -> Option<PlacedPart> {
    let part = &parts[part_idx];
    if !part.can_possibly_place || budget.remaining == 0 {
        return None;
    }

    let spec = spec_by_side(side);
    let n_range = side_valid_n_range(part, anchor, gap_nm, grid_nm, spec)?;

    let tier0_edge = anchor_tier0_edge(anchor, gap_nm, spec);
    let tier0_k = k_n_from_facing_edge(part, i128::from(tier0_edge), grid_nm, spec);
    let part_n = part_span_n(part, spec);
    let tier_pitch_steps = ceil_grid_steps(i128::from(part_n) + i128::from(gap_nm), grid_nm).max(1);

    let valid_t_bounds = feasible_t_range(part, spec);
    let feasible_min_t = i128::from(box_min_t(part.bounds, spec))
        + i128::from(valid_t_bounds.min) * i128::from(grid_nm);
    let feasible_max_t = i128::from(box_max_t(part.bounds, spec))
        + i128::from(valid_t_bounds.max) * i128::from(grid_nm);

    let g_gap = i128::from(gap_nm);
    let g_grid = i128::from(grid_nm);
    let n_dir = i128::from(spec.normal_dir);

    // Collect aligned tier facing edges already established on this side
    let mut aligned_tier_edges: Vec<i128> = Vec::with_capacity(2 + side_placed.len() * 2);
    aligned_tier_edges.push(i128::from(tier0_edge));
    if let Some(edge) = options.preferred_normal_edge {
        aligned_tier_edges.push(i128::from(edge));
    }
    for p in side_placed {
        aligned_tier_edges.push(i128::from(facing_edge(p.bounds, spec)));
        aligned_tier_edges.push(i128::from(outer_edge(p.bounds, spec)) + n_dir * g_gap);
    }

    // Collect candidate critical normal coordinates (kN)
    let mut normal_lines: Vec<i64> = Vec::new();
    let mut add_kn = |k: i128| {
        if k >= i128::from(n_range.min) && k <= i128::from(n_range.max) {
            normal_lines.push(k as i64);
        }
    };

    add_kn(i128::from(tier0_k));
    if let Some(edge) = options.preferred_normal_edge {
        add_kn(i128::from(k_n_from_facing_edge(
            part,
            i128::from(edge),
            grid_nm,
            spec,
        )));
    }
    for step in 1..=MAX_TIER_STEPS {
        add_kn(i128::from(tier0_k) + n_dir * i128::from(step) * i128::from(tier_pitch_steps));
    }
    for p in side_placed {
        add_kn(i128::from(k_n_from_facing_edge(
            part,
            i128::from(facing_edge(p.bounds, spec)),
            grid_nm,
            spec,
        )));
        add_kn(i128::from(k_n_from_facing_edge(
            part,
            i128::from(outer_edge(p.bounds, spec)) + n_dir * g_gap,
            grid_nm,
            spec,
        )));
    }

    let target_n_delta = i128::from(pt_n(part.target, spec)) - i128::from(pt_n(part.pin, spec));
    add_kn(i128::from(floor_grid_steps(target_n_delta, grid_nm)));
    add_kn(i128::from(ceil_grid_steps(target_n_delta, grid_nm)));
    add_kn(i128::from(n_range.min));
    add_kn(i128::from(n_range.max));

    // Critical lines from all placed parts and relevant obstacles overlapping feasible tangent span
    let mut add_blocker_normal_lines = |b: BoundsNm| {
        if i128::from(box_max_t(b, spec)) + g_gap <= feasible_min_t
            || i128::from(box_min_t(b, spec)) - g_gap >= feasible_max_t
        {
            return;
        }
        add_kn(i128::from(k_n_from_facing_edge(
            part,
            i128::from(outer_edge(b, spec)) + n_dir * g_gap,
            grid_nm,
            spec,
        )));
        add_kn(i128::from(k_n_from_outer_edge(
            part,
            i128::from(facing_edge(b, spec)) - n_dir * g_gap,
            grid_nm,
            spec,
        )));
    };
    for p in placed {
        add_blocker_normal_lines(p.bounds);
    }
    for &o in &part.relevant_obstacles {
        add_blocker_normal_lines(o);
    }

    normal_lines.sort_unstable();
    normal_lines.dedup();
    normal_lines.sort_unstable_by(|&a, &b| {
        let da = (i128::from(a) - i128::from(tier0_k)) * n_dir;
        let db = (i128::from(b) - i128::from(tier0_k)) * n_dir;
        da.cmp(&db).then_with(|| a.cmp(&b))
    });
    if normal_lines.len() > MAX_NORMAL_LINES {
        normal_lines.truncate(MAX_NORMAL_LINES);
    }

    // Tangent alignment cues (lanes established by earlier parts on this side + anchor edges)
    let target_t = pt_t(part.target, spec);
    let orig_pin_t = pt_t(part.pin, spec);
    let orig_min_t = box_min_t(part.bounds, spec);
    let orig_max_t = box_max_t(part.bounds, spec);
    let orig_center_2x = i128::from(orig_min_t) + i128::from(orig_max_t);
    let anchor_min_t = box_min_t(anchor, spec);
    let anchor_max_t = box_max_t(anchor, spec);

    let target_t_delta = i128::from(target_t) - i128::from(orig_pin_t);
    let ideal_kt_floor = floor_grid_steps(target_t_delta, grid_nm);
    let ideal_kt_ceil = ceil_grid_steps(target_t_delta, grid_nm);

    let (pref_kt_floor, pref_kt_ceil) = match options.preferred_tangent {
        Some(pref_t) => {
            let delta = pref_t - (orig_pin_t as f64);
            (
                Some(floor_grid_steps_f64(delta, grid_nm)),
                Some(ceil_grid_steps_f64(delta, grid_nm)),
            )
        }
        None => (None, None),
    };

    let mut lane_cue_list: Vec<i64> = Vec::with_capacity(2 + side_placed.len() * 3);
    let mut add_lane_cue = |k: i64| {
        if k >= valid_t_bounds.min && k <= valid_t_bounds.max {
            lane_cue_list.push(k);
        }
    };
    add_lane_cue(ceil_grid_steps(
        i128::from(anchor_min_t) - i128::from(orig_min_t),
        grid_nm,
    ));
    add_lane_cue(floor_grid_steps(
        i128::from(anchor_max_t) - i128::from(orig_max_t),
        grid_nm,
    ));

    let mut placed_lane_min_t: Vec<i64> = Vec::with_capacity(side_placed.len());
    let mut placed_lane_max_t: Vec<i64> = Vec::with_capacity(side_placed.len());
    let mut placed_lane_center_2x: Vec<i128> = Vec::with_capacity(side_placed.len());
    for p in side_placed {
        let p_min_t = box_min_t(p.bounds, spec);
        let p_max_t = box_max_t(p.bounds, spec);
        let p_center_2x = i128::from(p_min_t) + i128::from(p_max_t);
        placed_lane_min_t.push(p_min_t);
        placed_lane_max_t.push(p_max_t);
        placed_lane_center_2x.push(p_center_2x);
        add_lane_cue(round_grid_steps_i128(
            i128::from(p_min_t) - i128::from(orig_min_t),
            grid_nm,
        ));
        add_lane_cue(round_grid_steps_i128(
            i128::from(p_max_t) - i128::from(orig_max_t),
            grid_nm,
        ));
        add_lane_cue(round_grid_steps_half_nm(
            p_center_2x - orig_center_2x,
            grid_nm,
        ));
    }
    lane_cue_list.sort_unstable();
    lane_cue_list.dedup();

    // Active blockers for collision projection
    let mut blockers: Vec<BoundsNm> =
        Vec::with_capacity(1 + part.relevant_obstacles.len() + placed.len());
    blockers.push(anchor);
    blockers.extend_from_slice(&part.relevant_obstacles);
    for p in placed {
        blockers.push(p.bounds);
    }

    let orig_min_n = box_min_n(part.bounds, spec);
    let orig_max_n = box_max_n(part.bounds, spec);

    let mut best: Option<PlacedPart> = None;
    let mut forbidden: Vec<Interval> = Vec::new();
    let mut cand_kts: Vec<i64> = Vec::new();

    for k_n in normal_lines {
        if budget.remaining == 0 {
            break;
        }

        let Some(valid_t) = exact_valid_tangent_range(part, k_n, grid_nm, max_reach_nm, spec)
        else {
            continue;
        };

        let d_n = i128::from(k_n) * g_grid;
        let p_min_n = i128::from(orig_min_n) + d_n;
        let p_max_n = i128::from(orig_max_n) + d_n;
        let facing_n = if spec.normal_dir == 1 {
            p_min_n
        } else {
            p_max_n
        };
        let tier_offset = ((facing_n - i128::from(tier0_edge)) * n_dir).max(0) as i64;

        // Project blockers that overlap [p_min_n - gap_nm, p_max_n + gap_nm] strictly
        forbidden.clear();
        for &b in &blockers {
            if p_min_n < i128::from(box_max_n(b, spec)) + g_gap
                && p_max_n > i128::from(box_min_n(b, spec)) - g_gap
            {
                let f_min = strict_ceil_grid_steps(
                    i128::from(box_min_t(b, spec)) - g_gap - i128::from(orig_max_t),
                    grid_nm,
                );
                let f_max = strict_floor_grid_steps(
                    i128::from(box_max_t(b, spec)) + g_gap - i128::from(orig_min_t),
                    grid_nm,
                );
                if f_min <= f_max {
                    forbidden.push(Interval {
                        min: f_min,
                        max: f_max,
                    });
                }
            }
        }

        let free_intervals = compute_free_intervals(valid_t.min, valid_t.max, &mut forbidden);
        if free_intervals.is_empty() {
            continue;
        }

        let tier_aligned = aligned_tier_edges
            .iter()
            .any(|&edge| (facing_n - edge).abs() < g_grid);
        let tier_align_penalty = if tier_aligned {
            0.0
        } else {
            0.15 * (part.ref_span as f64)
        };
        let preferred_normal_penalty = match options.preferred_normal_edge {
            Some(edge) if (facing_n - i128::from(edge)).abs() >= g_grid => {
                0.04 * (part.ref_span as f64)
            }
            _ => 0.0,
        };

        for interval in free_intervals {
            if budget.remaining == 0 {
                break;
            }

            // Preserve exact JS Set insertion order for candidate tangent grid steps:
            // ideal floor, ideal ceil, optional preferred floor/ceil, then sorted lane cues.
            cand_kts.clear();
            let push_prefix = |list: &mut Vec<i64>, v: i64| {
                if !list.contains(&v) {
                    list.push(v);
                }
            };
            push_prefix(
                &mut cand_kts,
                ideal_kt_floor.clamp(interval.min, interval.max),
            );
            push_prefix(
                &mut cand_kts,
                ideal_kt_ceil.clamp(interval.min, interval.max),
            );
            if let (Some(pf), Some(pc)) = (pref_kt_floor, pref_kt_ceil) {
                push_prefix(&mut cand_kts, pf.clamp(interval.min, interval.max));
                push_prefix(&mut cand_kts, pc.clamp(interval.min, interval.max));
            }
            let prefix_len = cand_kts.len();
            let start_cue = lane_cue_list.partition_point(|&c| c < interval.min);
            for &cue in &lane_cue_list[start_cue..] {
                if cue > interval.max {
                    break;
                }
                if !cand_kts[..prefix_len].contains(&cue) {
                    cand_kts.push(cue);
                }
            }

            for &k_t in &cand_kts {
                if budget.remaining == 0 {
                    break;
                }
                budget.remaining -= 1;

                let (kx, ky) = if spec.horizontal_normal {
                    (k_n, k_t)
                } else {
                    (k_t, k_n)
                };
                let dx_128 = i128::from(kx) * g_grid;
                let dy_128 = i128::from(ky) * g_grid;

                // Final exact belt-and-suspenders verification of all hard constraints
                let Some(cand_bounds) =
                    translate_bounds_checked(part.bounds, dx_128, dy_128, usable)
                else {
                    continue;
                };
                let dx_nm = dx_128 as i64;
                let dy_nm = dy_128 as i64;
                let new_pin_x = (i128::from(part.pin.x_nm) + dx_128) as i64;
                let new_pin_y = (i128::from(part.pin.y_nm) + dy_128) as i64;
                let new_dx = new_pin_x - part.target.x_nm;
                let new_dy = new_pin_y - part.target.y_nm;
                if !within_reach(new_dx, new_dy, max_reach_nm) {
                    continue;
                }
                if !is_shorter(new_dx, new_dy, part.orig_dx, part.orig_dy) {
                    continue;
                }

                let mut clear = true;
                for &b in &blockers {
                    if !boxes_clear(cand_bounds, b, gap_nm) {
                        clear = false;
                        break;
                    }
                }
                if !clear {
                    continue;
                }

                let dist = (new_dx as f64).hypot(new_dy as f64);
                let cand_min_t = box_min_t(cand_bounds, spec);
                let cand_max_t = box_max_t(cand_bounds, spec);
                let cand_center_2x = i128::from(cand_min_t) + i128::from(cand_max_t);
                let cand_pin_t = if spec.horizontal_normal {
                    new_pin_y
                } else {
                    new_pin_x
                };

                // Lane alignment reward for outer tiers (tier_offset >= grid_nm)
                let mut lane_align_penalty = 0.0;
                if tier_offset >= grid_nm && !placed_lane_center_2x.is_empty() {
                    let mut lane_aligned = false;
                    for j in 0..placed_lane_center_2x.len() {
                        if (i128::from(cand_min_t) - i128::from(placed_lane_min_t[j])).abs()
                            <= g_grid
                            || (i128::from(cand_max_t) - i128::from(placed_lane_max_t[j])).abs()
                                <= g_grid
                            || (cand_center_2x - placed_lane_center_2x[j]).abs() <= 2 * g_grid
                        {
                            lane_aligned = true;
                            break;
                        }
                    }
                    if !lane_aligned {
                        lane_align_penalty = 0.10 * (part.ref_span as f64);
                    }
                }

                let pref_tan_penalty = match options.preferred_tangent {
                    Some(pref_t) => 0.05 * ((cand_pin_t as f64) - pref_t).abs(),
                    None => 0.0,
                };

                let overhang = (i128::from(anchor_min_t) - i128::from(cand_min_t)).max(0)
                    + (i128::from(cand_max_t) - i128::from(anchor_max_t)).max(0);
                let overhang_penalty = 0.03 * (overhang as f64);

                let score = dist
                    + tier_align_penalty
                    + preferred_normal_penalty
                    + lane_align_penalty
                    + pref_tan_penalty
                    + overhang_penalty
                    + options.side_rank_penalty;

                let candidate = PlacedPart {
                    part_idx,
                    side,
                    kx,
                    ky,
                    dx_nm,
                    dy_nm,
                    bounds: cand_bounds,
                    pin_x: new_pin_x,
                    pin_y: new_pin_y,
                    dist,
                    tier_offset,
                    score,
                };

                if options.stop_on_first {
                    return Some(candidate);
                }
                if match &best {
                    None => true,
                    Some(b) => compare_candidates(&candidate, b, parts) == Ordering::Less,
                } {
                    best = Some(candidate);
                }
            }
        }
    }

    best
}

#[allow(clippy::too_many_arguments)]
fn make_placed_candidate(
    part_idx: usize,
    part: &PartInfo,
    side: Side,
    kx: i64,
    ky: i64,
    usable: BoundsNm,
    anchor: BoundsNm,
    blockers: &[BoundsNm],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    score: f64,
) -> Option<PlacedPart> {
    let spec = spec_by_side(side);
    let dx_128 = i128::from(kx) * i128::from(grid_nm);
    let dy_128 = i128::from(ky) * i128::from(grid_nm);
    let cand_bounds = translate_bounds_checked(part.bounds, dx_128, dy_128, usable)?;
    let dx_nm = dx_128 as i64;
    let dy_nm = dy_128 as i64;

    let new_pin_x = (i128::from(part.pin.x_nm) + dx_128) as i64;
    let new_pin_y = (i128::from(part.pin.y_nm) + dy_128) as i64;
    let new_dx = new_pin_x - part.target.x_nm;
    let new_dy = new_pin_y - part.target.y_nm;
    if !within_reach(new_dx, new_dy, max_reach_nm) {
        return None;
    }
    if !is_shorter(new_dx, new_dy, part.orig_dx, part.orig_dy) {
        return None;
    }

    for &b in blockers {
        if !boxes_clear(cand_bounds, b, gap_nm) {
            return None;
        }
    }

    let tier0_edge = anchor_tier0_edge(anchor, gap_nm, spec);
    let facing_n = facing_edge(cand_bounds, spec);
    let tier_offset = ((i128::from(facing_n) - i128::from(tier0_edge))
        * i128::from(spec.normal_dir))
    .max(0) as i64;

    Some(PlacedPart {
        part_idx,
        side,
        kx,
        ky,
        dx_nm,
        dy_nm,
        bounds: cand_bounds,
        pin_x: new_pin_x,
        pin_y: new_pin_y,
        dist: (new_dx as f64).hypot(new_dy as f64),
        tier_offset,
        score,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn try_direct_slot(
    part_idx: usize,
    parts: &[PartInfo],
    side: Side,
    preferred_normal_edge: i64,
    candidate_kts: &[i64],
    usable: BoundsNm,
    anchor: BoundsNm,
    placed: &[PlacedPart],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    budget: &mut Budget,
) -> Option<PlacedPart> {
    let part = &parts[part_idx];
    if !part.can_possibly_place || budget.remaining == 0 {
        return None;
    }
    let spec = spec_by_side(side);
    let n_range = side_valid_n_range(part, anchor, gap_nm, grid_nm, spec)?;

    let k_n = k_n_from_facing_edge(part, i128::from(preferred_normal_edge), grid_nm, spec);
    if k_n < n_range.min || k_n > n_range.max {
        return None;
    }

    let mut blockers = Vec::with_capacity(1 + part.relevant_obstacles.len() + placed.len());
    blockers.push(anchor);
    blockers.extend_from_slice(&part.relevant_obstacles);
    for p in placed {
        blockers.push(p.bounds);
    }

    let mut tried: Vec<i64> = Vec::with_capacity(candidate_kts.len());
    for &k_t in candidate_kts {
        if tried.contains(&k_t) || budget.remaining == 0 {
            continue;
        }
        tried.push(k_t);
        budget.remaining -= 1;

        let (kx, ky) = if spec.horizontal_normal {
            (k_n, k_t)
        } else {
            (k_t, k_n)
        };
        if let Some(mut hit) = make_placed_candidate(
            part_idx,
            part,
            side,
            kx,
            ky,
            usable,
            anchor,
            &blockers,
            gap_nm,
            grid_nm,
            max_reach_nm,
            0.0,
        ) {
            hit.score = hit.dist;
            return Some(hit);
        }
    }
    None
}
