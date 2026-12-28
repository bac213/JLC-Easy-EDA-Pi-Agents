use std::cmp::Ordering;
use std::collections::HashSet;

use super::candidate::{compare_candidates, find_best_on_side, try_direct_slot};
use super::geometry::{
    anchor_tier0_edge, box_max_t, box_min_t, ceil_grid_steps, ceil_grid_steps_f64, compare_id,
    facing_edge, floor_grid_steps, floor_grid_steps_f64, outer_edge, part_span_n, part_span_t,
    pt_t, round_grid_steps_f64, solve_pav_1d,
};
use super::prepare::validate_and_prepare;
use super::types::{
    spec_by_side, AxisSpec, BoundsNm, Budget, FindOptions, PartInfo, PlacedPart, PlacementProblem,
    PreparedProblem, Side, SidePlanResult, SolverError, Translation, AXIS_SPECS,
    MAX_CANDIDATE_EVALS, MAX_ROWS_PER_SIDE, PASS2_RESERVE_EVALS,
};

fn score_side_plan(
    placed: Vec<PlacedPart>,
    parts: &[PartInfo],
    anchor: BoundsNm,
    gap_nm: i64,
    grid_nm: i64,
    spec: AxisSpec,
) -> SidePlanResult {
    let tier0_edge = i128::from(anchor_tier0_edge(anchor, gap_nm, spec));
    let anchor_min_t = i128::from(box_min_t(anchor, spec));
    let anchor_max_t = i128::from(box_max_t(anchor, spec));
    let g_grid = i128::from(grid_nm);

    let mut sum_dist = 0.0;
    let mut sum_overhang = 0.0;
    let mut sum_lane_penalty = 0.0;
    let mut sum_tan_span = 0.0;
    let mut distinct_tiers: Vec<i128> = Vec::new();

    for (i, p) in placed.iter().enumerate() {
        let part = &parts[p.part_idx];
        sum_dist += p.dist;
        sum_tan_span += part_span_t(part, spec) as f64;
        let f_edge = i128::from(facing_edge(p.bounds, spec));
        if !distinct_tiers.iter().any(|&e| (e - f_edge).abs() < g_grid) {
            distinct_tiers.push(f_edge);
        }
        let min_t = i128::from(box_min_t(p.bounds, spec));
        let max_t = i128::from(box_max_t(p.bounds, spec));
        sum_overhang += ((anchor_min_t - min_t).max(0) + (max_t - anchor_max_t).max(0)) as f64;

        if (f_edge - tier0_edge).abs() >= g_grid {
            let center_2x = min_t + max_t;
            let mut aligned = false;
            for (j, other) in placed.iter().enumerate() {
                if i == j {
                    continue;
                }
                if (i128::from(facing_edge(other.bounds, spec)) - f_edge).abs() < g_grid {
                    continue;
                }
                let o_min_t = i128::from(box_min_t(other.bounds, spec));
                let o_max_t = i128::from(box_max_t(other.bounds, spec));
                let o_center_2x = o_min_t + o_max_t;
                if (min_t - o_min_t).abs() <= g_grid
                    || (max_t - o_max_t).abs() <= g_grid
                    || (center_2x - o_center_2x).abs() <= 2 * g_grid
                {
                    aligned = true;
                    break;
                }
            }
            if !aligned {
                sum_lane_penalty += 0.12 * (part.ref_span as f64);
            }
        }
    }

    let mut inversions: usize = 0;
    for i in 0..placed.len() {
        let a = &placed[i];
        let a_target_t = pt_t(parts[a.part_idx].target, spec);
        let a_pin_t = i128::from(if spec.horizontal_normal {
            a.pin_y
        } else {
            a.pin_x
        });
        for b in &placed[(i + 1)..] {
            let b_target_t = pt_t(parts[b.part_idx].target, spec);
            let b_pin_t = i128::from(if spec.horizontal_normal {
                b.pin_y
            } else {
                b.pin_x
            });
            if (a_target_t < b_target_t && a_pin_t > b_pin_t + g_grid)
                || (b_target_t < a_target_t && b_pin_t > a_pin_t + g_grid)
            {
                inversions += 1;
            }
        }
    }

    let avg_tan_span = if !placed.is_empty() {
        sum_tan_span / (placed.len() as f64)
    } else {
        grid_nm as f64
    };
    let inversion_penalty = (inversions as f64) * 0.4 * avg_tan_span;
    let tier_scatter_penalty =
        (distinct_tiers.len().saturating_sub(1) as f64) * 0.15 * avg_tan_span;

    SidePlanResult {
        placed,
        total_score: sum_dist
            + 0.03 * sum_overhang
            + sum_lane_penalty
            + inversion_penalty
            + tier_scatter_penalty,
    }
}

fn compare_side_plans(a: &SidePlanResult, b: &SidePlanResult, parts: &[PartInfo]) -> Ordering {
    if a.placed.len() != b.placed.len() {
        return b.placed.len().cmp(&a.placed.len());
    }
    if (a.total_score - b.total_score).abs() > 1e-6 {
        return if a.total_score < b.total_score {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    let mut a_sorted = a.placed.clone();
    let mut b_sorted = b.placed.clone();
    a_sorted.sort_by(|x, y| compare_id(&parts[x.part_idx].id, &parts[y.part_idx].id));
    b_sorted.sort_by(|x, y| compare_id(&parts[x.part_idx].id, &parts[y.part_idx].id));
    for (x, y) in a_sorted.iter().zip(b_sorted.iter()) {
        let ord = compare_id(&parts[x.part_idx].id, &parts[y.part_idx].id)
            .then_with(|| x.dx_nm.cmp(&y.dx_nm))
            .then_with(|| x.dy_nm.cmp(&y.dy_nm));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

fn consider_plan(
    best_plan: &mut Option<SidePlanResult>,
    placed: Vec<PlacedPart>,
    parts: &[PartInfo],
    anchor: BoundsNm,
    gap_nm: i64,
    grid_nm: i64,
    spec: AxisSpec,
) {
    let evaluated = score_side_plan(placed, parts, anchor, gap_nm, grid_nm, spec);
    let replace = match best_plan {
        None => true,
        Some(best) => compare_side_plans(&evaluated, best, parts) == Ordering::Less,
    };
    if replace {
        *best_plan = Some(evaluated);
    }
}

#[allow(clippy::too_many_arguments)]
fn run_single_row_pav_plan(
    side_parts: &[usize],
    parts: &[PartInfo],
    side: Side,
    usable: BoundsNm,
    anchor: BoundsNm,
    base_placed: &[PlacedPart],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    budget: &mut Budget,
) -> Vec<PlacedPart> {
    let spec = spec_by_side(side);
    let m = side_parts.len();
    let mut targets = Vec::with_capacity(m);
    let mut lows = Vec::with_capacity(m);
    let mut highs = Vec::with_capacity(m);
    let mut min_seps = Vec::with_capacity(m.saturating_sub(1));

    let usable_min_t = i128::from(box_min_t(usable, spec));
    let usable_max_t = i128::from(box_max_t(usable, spec));
    let g_gap = i128::from(gap_nm);
    let g_grid = i128::from(grid_nm);

    for i in 0..m {
        let p = &parts[side_parts[i]];
        let orig_pin_t = i128::from(pt_t(p.pin, spec));
        let orig_min_t = i128::from(box_min_t(p.bounds, spec));
        let orig_max_t = i128::from(box_max_t(p.bounds, spec));
        let pin_off_min_t = orig_pin_t - orig_min_t;
        let pin_off_max_t = orig_max_t - orig_pin_t;
        targets.push(pt_t(p.target, spec) as f64);
        lows.push((usable_min_t + pin_off_min_t) as f64);
        highs.push((usable_max_t - pin_off_max_t) as f64);
        if i > 0 {
            let prev = &parts[side_parts[i - 1]];
            let prev_pin_off_max_t =
                i128::from(box_max_t(prev.bounds, spec)) - i128::from(pt_t(prev.pin, spec));
            min_seps.push((prev_pin_off_max_t + g_gap + pin_off_min_t) as f64);
        }
    }

    let pav_targets = solve_pav_1d(&targets, &min_seps, &lows, &highs);

    let mut discrete_k: Option<Vec<i64>> = None;
    if let Some(ref pav) = pav_targets {
        let mut lo = vec![0i64; m];
        let mut hi = vec![0i64; m];
        for i in 0..m {
            let p = &parts[side_parts[i]];
            lo[i] = if spec.horizontal_normal {
                p.usable_min_ky
            } else {
                p.usable_min_kx
            };
            hi[i] = if spec.horizontal_normal {
                p.usable_max_ky
            } else {
                p.usable_max_kx
            };
        }
        for i in 1..m {
            let prev = &parts[side_parts[i - 1]];
            let cur = &parts[side_parts[i]];
            let prev_max =
                i128::from(box_max_t(prev.bounds, spec)) + i128::from(lo[i - 1]) * g_grid;
            let req = ceil_grid_steps(
                prev_max + g_gap - i128::from(box_min_t(cur.bounds, spec)),
                grid_nm,
            );
            if req > lo[i] {
                lo[i] = req;
            }
        }
        for i in (0..m.saturating_sub(1)).rev() {
            let next = &parts[side_parts[i + 1]];
            let cur = &parts[side_parts[i]];
            let next_min =
                i128::from(box_min_t(next.bounds, spec)) + i128::from(hi[i + 1]) * g_grid;
            let req = floor_grid_steps(
                next_min - g_gap - i128::from(box_max_t(cur.bounds, spec)),
                grid_nm,
            );
            if req < hi[i] {
                hi[i] = req;
            }
        }
        if (0..m).all(|i| lo[i] <= hi[i]) {
            let mut dk = vec![0i64; m];
            for i in 0..m {
                let cur = &parts[side_parts[i]];
                let mut min_allowed = lo[i];
                if i > 0 {
                    let prev = &parts[side_parts[i - 1]];
                    let prev_max =
                        i128::from(box_max_t(prev.bounds, spec)) + i128::from(dk[i - 1]) * g_grid;
                    let req = ceil_grid_steps(
                        prev_max + g_gap - i128::from(box_min_t(cur.bounds, spec)),
                        grid_nm,
                    );
                    if req > min_allowed {
                        min_allowed = req;
                    }
                }
                let desired = round_grid_steps_f64(pav[i] - (pt_t(cur.pin, spec) as f64), grid_nm);
                dk[i] = desired.clamp(min_allowed, hi[i]);
            }
            discrete_k = Some(dk);
        }
    }

    let tier0_edge = anchor_tier0_edge(anchor, gap_nm, spec);
    let mut all_placed = base_placed.to_vec();
    let mut side_placed = Vec::with_capacity(m);

    for i in 0..m {
        let part_idx = side_parts[i];
        let p = &parts[part_idx];
        let mut hit = if let Some(ref dk) = discrete_k {
            try_direct_slot(
                part_idx,
                parts,
                side,
                tier0_edge,
                &[dk[i]],
                usable,
                anchor,
                &all_placed,
                gap_nm,
                grid_nm,
                max_reach_nm,
                budget,
            )
        } else {
            None
        };
        if hit.is_none() {
            hit = find_best_on_side(
                part_idx,
                parts,
                side,
                usable,
                anchor,
                &all_placed,
                &side_placed,
                gap_nm,
                grid_nm,
                max_reach_nm,
                budget,
                FindOptions {
                    preferred_tangent: Some(
                        pav_targets
                            .as_ref()
                            .map_or(pt_t(p.target, spec) as f64, |v| v[i]),
                    ),
                    preferred_normal_edge: Some(tier0_edge),
                    side_rank_penalty: 0.0,
                    stop_on_first: false,
                },
            );
        }
        if let Some(h) = hit {
            all_placed.push(h);
            side_placed.push(h);
        }
    }
    side_placed
}

#[allow(clippy::too_many_arguments)]
fn run_multi_row_pav_plan(
    side_parts: &[usize],
    rows: usize,
    parts: &[PartInfo],
    side: Side,
    usable: BoundsNm,
    anchor: BoundsNm,
    base_placed: &[PlacedPart],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    budget: &mut Budget,
) -> Vec<PlacedPart> {
    let spec = spec_by_side(side);
    let m = side_parts.len();
    let cols = (m + rows - 1) / rows;

    let mut col_groups: Vec<Vec<usize>> = Vec::with_capacity(cols);
    for c in 0..cols {
        let start = (c * m) / cols;
        let end = ((c + 1) * m) / cols;
        let mut group = side_parts[start..end].to_vec();
        group.sort_by(|&ai, &bi| {
            let a = &parts[ai];
            let b = &parts[bi];
            part_span_n(a, spec)
                .cmp(&part_span_n(b, spec))
                .then_with(|| a.side_inward[side as usize].cmp(&b.side_inward[side as usize]))
                .then_with(|| compare_id(&a.id, &b.id))
        });
        col_groups.push(group);
    }

    let mut col_widths = Vec::with_capacity(cols);
    let mut col_targets = Vec::with_capacity(cols);
    let mut col_lows = Vec::with_capacity(cols);
    let mut col_highs = Vec::with_capacity(cols);
    let mut col_min_seps = Vec::with_capacity(cols.saturating_sub(1));

    let usable_min_t = box_min_t(usable, spec) as f64;
    let usable_max_t = box_max_t(usable, spec) as f64;
    let gap_f = gap_nm as f64;

    for (c, group) in col_groups.iter().enumerate() {
        let mut max_w: i64 = 0;
        let mut sum_desired_center = 0.0;
        for &idx in group {
            let p = &parts[idx];
            let w = part_span_t(p, spec);
            if w > max_w {
                max_w = w;
            }
            let center_t =
                ((box_min_t(p.bounds, spec) as f64) + (box_max_t(p.bounds, spec) as f64)) / 2.0;
            let pin_offset_from_center = (pt_t(p.pin, spec) as f64) - center_t;
            sum_desired_center += (pt_t(p.target, spec) as f64) - pin_offset_from_center;
        }
        let max_w_f = max_w as f64;
        col_widths.push(max_w_f);
        col_targets.push(sum_desired_center / (group.len() as f64));
        col_lows.push(usable_min_t + max_w_f / 2.0);
        col_highs.push(usable_max_t - max_w_f / 2.0);
        if c > 0 {
            col_min_seps.push(col_widths[c - 1] / 2.0 + gap_f + max_w_f / 2.0);
        }
    }

    let pav_col_centers = solve_pav_1d(&col_targets, &col_min_seps, &col_lows, &col_highs);
    let mut actual_col_centers: Vec<Option<f64>> = vec![None; cols];
    let mut all_placed = base_placed.to_vec();
    let mut side_placed = Vec::with_capacity(m);

    let mut current_tier_edge = anchor_tier0_edge(anchor, gap_nm, spec);
    let max_group_len = col_groups.iter().map(|g| g.len()).max().unwrap_or(0);
    let mut cand_kts: Vec<i64> = Vec::with_capacity(6);

    for r in 0..max_group_len {
        let mut tier_max_outer: Option<i64> = None;
        let mut prev_in_row_max_t: Option<i64> = None;
        for c in 0..cols {
            let Some(&part_idx) = col_groups[c].get(r) else {
                continue;
            };
            let p = &parts[part_idx];
            let center_t =
                ((box_min_t(p.bounds, spec) as f64) + (box_max_t(p.bounds, spec) as f64)) / 2.0;
            let pin_offset_from_center = (pt_t(p.pin, spec) as f64) - center_t;
            let col_center =
                actual_col_centers[c].or_else(|| pav_col_centers.as_ref().map(|v| v[c]));
            let preferred_tangent = col_center.map_or(pt_t(p.target, spec) as f64, |cc| {
                cc + pin_offset_from_center
            });

            let mut hit = if col_center.is_some() {
                let delta_t = preferred_tangent - (pt_t(p.pin, spec) as f64);
                let k_round = round_grid_steps_f64(delta_t, grid_nm);
                let k_floor = floor_grid_steps_f64(delta_t, grid_nm);
                let k_ceil = ceil_grid_steps_f64(delta_t, grid_nm);
                cand_kts.clear();
                cand_kts.extend_from_slice(&[k_round, k_floor, k_ceil]);
                if let Some(prev_max_t) = prev_in_row_max_t {
                    cand_kts.push(ceil_grid_steps(
                        i128::from(prev_max_t) + i128::from(gap_nm)
                            - i128::from(box_min_t(p.bounds, spec)),
                        grid_nm,
                    ));
                }
                cand_kts.push(k_ceil + 1);
                cand_kts.push(k_floor - 1);
                try_direct_slot(
                    part_idx,
                    parts,
                    side,
                    current_tier_edge,
                    &cand_kts,
                    usable,
                    anchor,
                    &all_placed,
                    gap_nm,
                    grid_nm,
                    max_reach_nm,
                    budget,
                )
            } else {
                None
            };
            if hit.is_none() {
                hit = find_best_on_side(
                    part_idx,
                    parts,
                    side,
                    usable,
                    anchor,
                    &all_placed,
                    &side_placed,
                    gap_nm,
                    grid_nm,
                    max_reach_nm,
                    budget,
                    FindOptions {
                        preferred_tangent: Some(preferred_tangent),
                        preferred_normal_edge: Some(current_tier_edge),
                        side_rank_penalty: 0.0,
                        stop_on_first: false,
                    },
                );
            }
            if let Some(h) = hit {
                all_placed.push(h);
                side_placed.push(h);
                if actual_col_centers[c].is_none() {
                    actual_col_centers[c] = Some(
                        ((box_min_t(h.bounds, spec) as f64) + (box_max_t(h.bounds, spec) as f64))
                            / 2.0,
                    );
                }
                prev_in_row_max_t = Some(box_max_t(h.bounds, spec));
                let out = outer_edge(h.bounds, spec);
                if match tier_max_outer {
                    None => true,
                    Some(cur) => {
                        if spec.normal_dir == 1 {
                            out > cur
                        } else {
                            out < cur
                        }
                    }
                } {
                    tier_max_outer = Some(out);
                }
            }
        }
        if let Some(tmo) = tier_max_outer {
            current_tier_edge = tmo + spec.normal_dir * gap_nm;
        }
    }
    side_placed
}

#[allow(clippy::too_many_arguments)]
fn run_sequential_plan(
    ordered_parts: &[usize],
    parts: &[PartInfo],
    side: Side,
    usable: BoundsNm,
    anchor: BoundsNm,
    base_placed: &[PlacedPart],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    budget: &mut Budget,
) -> Vec<PlacedPart> {
    let mut all_placed = base_placed.to_vec();
    let mut side_placed = Vec::with_capacity(ordered_parts.len());
    for &part_idx in ordered_parts {
        if let Some(hit) = find_best_on_side(
            part_idx,
            parts,
            side,
            usable,
            anchor,
            &all_placed,
            &side_placed,
            gap_nm,
            grid_nm,
            max_reach_nm,
            budget,
            FindOptions {
                preferred_tangent: None,
                preferred_normal_edge: None,
                side_rank_penalty: 0.0,
                stop_on_first: false,
            },
        ) {
            all_placed.push(hit);
            side_placed.push(hit);
        }
    }
    side_placed
}

#[allow(clippy::too_many_arguments)]
fn solve_side(
    side: Side,
    raw_side_parts: &[usize],
    parts: &[PartInfo],
    usable: BoundsNm,
    anchor: BoundsNm,
    base_placed: &[PlacedPart],
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    budget: &mut Budget,
) -> Vec<PlacedPart> {
    if raw_side_parts.is_empty() {
        return Vec::new();
    }
    let spec = spec_by_side(side);

    let mut ordered = raw_side_parts.to_vec();
    ordered.sort_by(|&ai, &bi| {
        let a = &parts[ai];
        let b = &parts[bi];
        pt_t(a.target, spec)
            .cmp(&pt_t(b.target, spec))
            .then_with(|| a.side_inward[side as usize].cmp(&b.side_inward[side as usize]))
            .then_with(|| compare_id(&a.id, &b.id))
    });

    let mut placeable_on_side = Vec::with_capacity(ordered.len());
    for part_idx in ordered {
        let probe_cap = budget.remaining.min(1024);
        let mut probe_budget = Budget {
            remaining: probe_cap,
        };
        let ok = find_best_on_side(
            part_idx,
            parts,
            side,
            usable,
            anchor,
            base_placed,
            &[],
            gap_nm,
            grid_nm,
            max_reach_nm,
            &mut probe_budget,
            FindOptions {
                preferred_tangent: None,
                preferred_normal_edge: None,
                side_rank_penalty: 0.0,
                stop_on_first: true,
            },
        )
        .is_some();
        budget.remaining -= probe_cap - probe_budget.remaining;
        if ok {
            placeable_on_side.push(part_idx);
        }
    }

    if placeable_on_side.is_empty() {
        return Vec::new();
    }

    let mut best_plan: Option<SidePlanResult> = None;

    // Plan 1: Single-row PAV
    let single_row = run_single_row_pav_plan(
        &placeable_on_side,
        parts,
        side,
        usable,
        anchor,
        base_placed,
        gap_nm,
        grid_nm,
        max_reach_nm,
        budget,
    );
    let subset_indices: Option<Vec<usize>> =
        if !single_row.is_empty() && single_row.len() < placeable_on_side.len() {
            let placed_set: HashSet<usize> = single_row.iter().map(|p| p.part_idx).collect();
            Some(
                placeable_on_side
                    .iter()
                    .copied()
                    .filter(|idx| placed_set.contains(idx))
                    .collect(),
            )
        } else {
            None
        };
    consider_plan(
        &mut best_plan,
        single_row,
        parts,
        anchor,
        gap_nm,
        grid_nm,
        spec,
    );

    if let Some(subset) = subset_indices {
        let repacked = run_single_row_pav_plan(
            &subset,
            parts,
            side,
            usable,
            anchor,
            base_placed,
            gap_nm,
            grid_nm,
            max_reach_nm,
            budget,
        );
        consider_plan(
            &mut best_plan,
            repacked,
            parts,
            anchor,
            gap_nm,
            grid_nm,
            spec,
        );
    }

    // Plans 2..=MAX_ROWS_PER_SIDE: Compact multi-row/column matrices
    let max_rows = placeable_on_side.len().min(MAX_ROWS_PER_SIDE);
    let mut seen_cols: HashSet<usize> = HashSet::with_capacity(max_rows);
    seen_cols.insert(placeable_on_side.len());
    for rows in 2..=max_rows {
        if budget.remaining == 0 {
            break;
        }
        let cols = (placeable_on_side.len() + rows - 1) / rows;
        if !seen_cols.insert(cols) {
            continue;
        }
        let multi = run_multi_row_pav_plan(
            &placeable_on_side,
            rows,
            parts,
            side,
            usable,
            anchor,
            base_placed,
            gap_nm,
            grid_nm,
            max_reach_nm,
            budget,
        );
        consider_plan(&mut best_plan, multi, parts, anchor, gap_nm, grid_nm, spec);
    }

    // Sequential forward & reverse plans
    if budget.remaining > 0 {
        let seq_fwd = run_sequential_plan(
            &placeable_on_side,
            parts,
            side,
            usable,
            anchor,
            base_placed,
            gap_nm,
            grid_nm,
            max_reach_nm,
            budget,
        );
        consider_plan(
            &mut best_plan,
            seq_fwd,
            parts,
            anchor,
            gap_nm,
            grid_nm,
            spec,
        );
    }
    if placeable_on_side.len() >= 2 && budget.remaining > 0 {
        let reversed: Vec<usize> = placeable_on_side.iter().copied().rev().collect();
        let seq_rev = run_sequential_plan(
            &reversed,
            parts,
            side,
            usable,
            anchor,
            base_placed,
            gap_nm,
            grid_nm,
            max_reach_nm,
            budget,
        );
        consider_plan(
            &mut best_plan,
            seq_rev,
            parts,
            anchor,
            gap_nm,
            grid_nm,
            spec,
        );
    }

    best_plan.map_or_else(Vec::new, |p| p.placed)
}

/// Solves on-grid translations for movable peripheral parts around a fixed anchor.
pub fn solve_peripherals(problem: &PlacementProblem) -> Result<Vec<Translation>, SolverError> {
    let PreparedProblem {
        usable,
        anchor,
        parts,
        gap_nm,
        grid_nm,
        max_reach_nm,
    } = validate_and_prepare(problem)?;

    if parts.is_empty() {
        return Ok(Vec::new());
    }

    let mut budget = Budget {
        remaining: MAX_CANDIDATE_EVALS,
    };

    let mut by_side: [Vec<usize>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for (idx, part) in parts.iter().enumerate() {
        if part.can_possibly_place {
            by_side[part.primary_side as usize].push(idx);
        }
    }

    // Pass 1: Place parts on their primary side with fair budget slicing
    let mut placed: Vec<PlacedPart> = Vec::with_capacity(parts.len());
    let mut placed_mask = vec![false; parts.len()];
    let active_sides: Vec<AxisSpec> = AXIS_SPECS
        .iter()
        .copied()
        .filter(|s| !by_side[s.index].is_empty())
        .collect();
    let mut pass1_pool = MAX_CANDIDATE_EVALS - PASS2_RESERVE_EVALS;

    for (i, spec) in active_sides.iter().enumerate() {
        let sides_left = active_sides.len() - i;
        let share = (pass1_pool / sides_left).max(1);
        let mut side_budget = Budget { remaining: share };
        let side_result = solve_side(
            spec.side,
            &by_side[spec.index],
            &parts,
            usable,
            anchor,
            &placed,
            gap_nm,
            grid_nm,
            max_reach_nm,
            &mut side_budget,
        );
        let used = share - side_budget.remaining;
        pass1_pool = pass1_pool.saturating_sub(used);
        budget.remaining = budget.remaining.saturating_sub(used);
        for item in side_result {
            placed_mask[item.part_idx] = true;
            placed.push(item);
        }
    }

    // Pass 2: Spillover for parts that could not fit on their primary side
    let mut remaining: Vec<usize> = parts
        .iter()
        .enumerate()
        .filter(|&(idx, p)| p.can_possibly_place && !placed_mask[idx])
        .map(|(idx, _)| idx)
        .collect();
    remaining.sort_by(|&ai, &bi| {
        let a = &parts[ai];
        let b = &parts[bi];
        let sa = spec_by_side(a.primary_side);
        let sb = spec_by_side(b.primary_side);
        sa.index
            .cmp(&sb.index)
            .then_with(|| pt_t(a.target, sa).cmp(&pt_t(b.target, sb)))
            .then_with(|| {
                a.side_inward[a.primary_side as usize].cmp(&b.side_inward[b.primary_side as usize])
            })
            .then_with(|| compare_id(&a.id, &b.id))
    });

    for part_idx in remaining {
        if budget.remaining == 0 {
            break;
        }
        let part = &parts[part_idx];
        let mut best_spill: Option<PlacedPart> = None;
        for (rank, &side) in part.ranked_sides.iter().enumerate() {
            let side_placed: Vec<PlacedPart> =
                placed.iter().copied().filter(|p| p.side == side).collect();
            let cand = find_best_on_side(
                part_idx,
                &parts,
                side,
                usable,
                anchor,
                &placed,
                &side_placed,
                gap_nm,
                grid_nm,
                max_reach_nm,
                &mut budget,
                FindOptions {
                    preferred_tangent: None,
                    preferred_normal_edge: None,
                    side_rank_penalty: (rank as f64) * 0.25 * (part.ref_span as f64),
                    stop_on_first: false,
                },
            );
            if let Some(c) = cand {
                let replace = match &best_spill {
                    None => true,
                    Some(b) => compare_candidates(&c, b, &parts) == Ordering::Less,
                };
                if replace {
                    best_spill = Some(c);
                }
            }
        }
        if let Some(spill) = best_spill {
            placed_mask[part_idx] = true;
            placed.push(spill);
        }
    }

    placed.sort_by(|a, b| compare_id(&parts[a.part_idx].id, &parts[b.part_idx].id));
    Ok(placed
        .into_iter()
        .map(|p| Translation {
            id: parts[p.part_idx].id.clone(),
            dx_nm: p.dx_nm,
            dy_nm: p.dy_nm,
        })
        .collect())
}
