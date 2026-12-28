use std::collections::HashSet;

use super::geometry::{
    assert_bounds, assert_point, boxes_clear, ceil_grid_steps, compare_id, dist_sq_i128,
    facing_edge, floor_grid_steps, is_valid_coord, pt_n,
};
use super::types::{
    spec_by_side, BoundsNm, PartInfo, PlacementProblem, PointNm, PreparedProblem, Side,
    SolverError, MAX_GRID_STEPS,
};

pub(super) fn validate_and_prepare(problem: &PlacementProblem) -> Result<PreparedProblem, SolverError> {
    let usable = assert_bounds(problem.usable, "usable")?;
    let anchor = assert_bounds(problem.anchor, "anchor")?;
    if !is_valid_coord(problem.gap_nm) || problem.gap_nm < 0 {
        return Err(SolverError::new("invalid gapNm"));
    }
    if !is_valid_coord(problem.grid_nm) || problem.grid_nm <= 0 {
        return Err(SolverError::new("invalid gridNm"));
    }
    if !is_valid_coord(problem.max_reach_nm) || problem.max_reach_nm <= 0 {
        return Err(SolverError::new("invalid maxReachNm"));
    }

    let gap_nm = problem.gap_nm;
    let grid_nm = problem.grid_nm;
    let max_reach_nm = problem.max_reach_nm;

    let mut max_coord_abs: u64 = [
        usable.min_x_nm.unsigned_abs(),
        usable.max_x_nm.unsigned_abs(),
        usable.min_y_nm.unsigned_abs(),
        usable.max_y_nm.unsigned_abs(),
        anchor.min_x_nm.unsigned_abs(),
        anchor.max_x_nm.unsigned_abs(),
        anchor.min_y_nm.unsigned_abs(),
        anchor.max_y_nm.unsigned_abs(),
        gap_nm as u64,
        max_reach_nm as u64,
    ]
    .into_iter()
    .max()
    .unwrap_or(0);

    let mut raw_obstacles = Vec::with_capacity(problem.obstacles.len());
    for (idx, &obs) in problem.obstacles.iter().enumerate() {
        let b = assert_bounds(obs, &format!("obstacles[{idx}]"))?;
        max_coord_abs = max_coord_abs
            .max(b.min_x_nm.unsigned_abs())
            .max(b.max_x_nm.unsigned_abs())
            .max(b.min_y_nm.unsigned_abs())
            .max(b.max_y_nm.unsigned_abs());
        raw_obstacles.push(b);
    }

    let mut seen_ids: HashSet<&str> = HashSet::with_capacity(problem.parts.len());
    let mut validated_parts: Vec<(&str, BoundsNm, PointNm, PointNm)> =
        Vec::with_capacity(problem.parts.len());
    for (i, raw) in problem.parts.iter().enumerate() {
        if raw.id.is_empty() {
            return Err(SolverError::new(format!("invalid part id at index {i}")));
        }
        if !seen_ids.insert(raw.id.as_str()) {
            return Err(SolverError::new(format!("duplicate part id: {}", raw.id)));
        }
        let bounds = assert_bounds(raw.bounds, &format!("parts[{}].bounds", raw.id))?;
        let pin = assert_point(raw.pin, &format!("parts[{}].pin", raw.id))?;
        let target = assert_point(raw.target, &format!("parts[{}].target", raw.id))?;
        max_coord_abs = max_coord_abs
            .max(bounds.min_x_nm.unsigned_abs())
            .max(bounds.max_x_nm.unsigned_abs())
            .max(bounds.min_y_nm.unsigned_abs())
            .max(bounds.max_y_nm.unsigned_abs())
            .max(pin.x_nm.unsigned_abs())
            .max(pin.y_nm.unsigned_abs())
            .max(target.x_nm.unsigned_abs())
            .max(target.y_nm.unsigned_abs());
        validated_parts.push((raw.id.as_str(), bounds, pin, target));
    }

    let step_numer = i128::from(max_coord_abs) * 2 + i128::from(gap_nm) + i128::from(max_reach_nm);
    if step_numer > MAX_GRID_STEPS * i128::from(grid_nm) {
        return Err(SolverError::new("gridNm too small for coordinate range"));
    }

    // Canonicalize obstacles so obstacle order never affects results, and filter out
    // obstacles too far from usable to ever interact with any valid placement.
    let mut obstacles: Vec<BoundsNm> = raw_obstacles
        .into_iter()
        .filter(|&o| !boxes_clear(o, usable, gap_nm))
        .collect();
    obstacles.sort_unstable_by(|a, b| {
        a.min_x_nm
            .cmp(&b.min_x_nm)
            .then_with(|| a.min_y_nm.cmp(&b.min_y_nm))
            .then_with(|| a.max_x_nm.cmp(&b.max_x_nm))
            .then_with(|| a.max_y_nm.cmp(&b.max_y_nm))
    });
    obstacles.dedup();

    let mut parts = Vec::with_capacity(validated_parts.len());
    for (id, bounds, pin, target) in validated_parts {
        let width = bounds.max_x_nm - bounds.min_x_nm;
        let height = bounds.max_y_nm - bounds.min_y_nm;
        let ref_span = width.max(height).max(grid_nm);
        let orig_dx = pin.x_nm - target.x_nm;
        let orig_dy = pin.y_nm - target.y_nm;
        let orig_dist_sq = dist_sq_i128(orig_dx, orig_dy);

        let usable_min_kx = ceil_grid_steps(
            i128::from(usable.min_x_nm) - i128::from(bounds.min_x_nm),
            grid_nm,
        );
        let usable_max_kx = floor_grid_steps(
            i128::from(usable.max_x_nm) - i128::from(bounds.max_x_nm),
            grid_nm,
        );
        let usable_min_ky = ceil_grid_steps(
            i128::from(usable.min_y_nm) - i128::from(bounds.min_y_nm),
            grid_nm,
        );
        let usable_max_ky = floor_grid_steps(
            i128::from(usable.max_y_nm) - i128::from(bounds.max_y_nm),
            grid_nm,
        );

        let reach_min_kx =
            ceil_grid_steps(-i128::from(max_reach_nm) - i128::from(orig_dx), grid_nm);
        let reach_max_kx =
            floor_grid_steps(i128::from(max_reach_nm) - i128::from(orig_dx), grid_nm);
        let reach_min_ky =
            ceil_grid_steps(-i128::from(max_reach_nm) - i128::from(orig_dy), grid_nm);
        let reach_max_ky =
            floor_grid_steps(i128::from(max_reach_nm) - i128::from(orig_dy), grid_nm);

        let feasible_min_kx = usable_min_kx.max(reach_min_kx);
        let feasible_max_kx = usable_max_kx.min(reach_max_kx);
        let feasible_min_ky = usable_min_ky.max(reach_min_ky);
        let feasible_max_ky = usable_max_ky.min(reach_max_ky);

        let can_possibly_place = orig_dist_sq > 0
            && feasible_min_kx <= feasible_max_kx
            && feasible_min_ky <= feasible_max_ky;

        let side_inward = [
            target.x_nm - anchor.min_x_nm, // Left
            anchor.max_x_nm - target.x_nm, // Right
            target.y_nm - anchor.min_y_nm, // Bottom
            anchor.max_y_nm - target.y_nm, // Top
        ];

        // Compare both pad offsets at a flush first row, not just the nearest
        // anchor edge. The common gap cancels out.
        let span = |side: Side| -> i128 {
            let spec = spec_by_side(side);
            i128::from(side_inward[side as usize])
                + i128::from(spec.normal_dir)
                    * (i128::from(pt_n(pin, spec)) - i128::from(facing_edge(bounds, spec)))
        };
        let mut ranked_sides = [Side::Left, Side::Right, Side::Bottom, Side::Top];
        ranked_sides.sort_by(|&a, &b| {
            span(a)
                .cmp(&span(b))
                .then_with(|| side_inward[a as usize].cmp(&side_inward[b as usize]))
                .then_with(|| spec_by_side(a).index.cmp(&spec_by_side(b).index))
        });

        let relevant_obstacles = if can_possibly_place {
            let feasible_envelope = BoundsNm {
                min_x_nm: (i128::from(bounds.min_x_nm)
                    + i128::from(feasible_min_kx) * i128::from(grid_nm))
                    as i64,
                min_y_nm: (i128::from(bounds.min_y_nm)
                    + i128::from(feasible_min_ky) * i128::from(grid_nm))
                    as i64,
                max_x_nm: (i128::from(bounds.max_x_nm)
                    + i128::from(feasible_max_kx) * i128::from(grid_nm))
                    as i64,
                max_y_nm: (i128::from(bounds.max_y_nm)
                    + i128::from(feasible_max_ky) * i128::from(grid_nm))
                    as i64,
            };
            obstacles
                .iter()
                .copied()
                .filter(|&o| !boxes_clear(o, feasible_envelope, gap_nm))
                .collect()
        } else {
            Vec::new()
        };

        parts.push(PartInfo {
            id: id.to_owned(),
            bounds,
            pin,
            target,
            width,
            height,
            ref_span,
            orig_dx,
            orig_dy,
            orig_dist_sq,
            usable_min_kx,
            usable_max_kx,
            usable_min_ky,
            usable_max_ky,
            feasible_min_kx,
            feasible_max_kx,
            feasible_min_ky,
            feasible_max_ky,
            side_inward,
            ranked_sides,
            primary_side: ranked_sides[0],
            relevant_obstacles,
            can_possibly_place,
        });
    }

    parts.sort_by(|a, b| compare_id(&a.id, &b.id));
    Ok(PreparedProblem {
        usable,
        anchor,
        parts,
        gap_nm,
        grid_nm,
        max_reach_nm,
    })
}
