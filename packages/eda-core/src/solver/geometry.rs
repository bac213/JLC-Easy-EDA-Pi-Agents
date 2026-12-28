use std::cmp::Ordering;

use super::types::{AxisSpec, BoundsNm, Interval, PartInfo, PointNm, SolverError, MAX_ABS_NM};

#[inline]
pub(crate) fn proper_cross(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> bool {
    let orient = |p: PointNm, q: PointNm, r: PointNm| -> i128 {
        let x1 = (q.x_nm - p.x_nm) as i128;
        let y1 = (q.y_nm - p.y_nm) as i128;
        let x2 = (r.x_nm - p.x_nm) as i128;
        let y2 = (r.y_nm - p.y_nm) as i128;
        x1 * y2 - y1 * x2
    };
    let o1 = orient(a, b, c);
    let o2 = orient(a, b, d);
    let o3 = orient(c, d, a);
    let o4 = orient(c, d, b);
    ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
}

/// Exact segment/AABB slab test matching TS `placementQuality.ts::intersects`.
#[inline]
pub(crate) fn segment_intersects_box(a: PointNm, b: PointNm, r: BoundsNm) -> bool {
    let mut lo = 0.0f64;
    let mut hi = 1.0f64;
    let clip = |x: i64, dx: i64, min: i64, max: i64, lo: &mut f64, hi: &mut f64| -> bool {
        if dx == 0 {
            return min <= x && x <= max;
        }
        let u = (min - x) as f64 / dx as f64;
        let v = (max - x) as f64 / dx as f64;
        *lo = lo.max(u.min(v));
        *hi = hi.min(u.max(v));
        *lo <= *hi
    };
    clip(a.x_nm, b.x_nm - a.x_nm, r.min_x_nm, r.max_x_nm, &mut lo, &mut hi)
        && clip(a.y_nm, b.y_nm - a.y_nm, r.min_y_nm, r.max_y_nm, &mut lo, &mut hi)
}

/// Matches JS `<` / `>` string comparison (UTF-16 code-unit order).
#[inline]
pub(crate) fn compare_id(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.as_bytes().cmp(b.as_bytes())
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

#[inline]
pub(super) fn is_valid_coord(value: i64) -> bool {
    value.unsigned_abs() <= MAX_ABS_NM as u64
}

pub(super) fn assert_bounds(b: BoundsNm, label: &str) -> Result<BoundsNm, SolverError> {
    if !is_valid_coord(b.min_x_nm)
        || !is_valid_coord(b.min_y_nm)
        || !is_valid_coord(b.max_x_nm)
        || !is_valid_coord(b.max_y_nm)
        || b.min_x_nm >= b.max_x_nm
        || b.min_y_nm >= b.max_y_nm
    {
        return Err(SolverError::new(format!("invalid {label}")));
    }
    Ok(b)
}

pub(super) fn assert_point(p: PointNm, label: &str) -> Result<PointNm, SolverError> {
    if !is_valid_coord(p.x_nm) || !is_valid_coord(p.y_nm) {
        return Err(SolverError::new(format!("invalid {label}")));
    }
    Ok(p)
}

/// Smallest integer `k` with `k * grid_nm >= min_delta` (exact, `grid_nm > 0`).
#[inline]
pub(super) fn ceil_grid_steps(min_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (min_delta + g - 1).div_euclid(g) as i64
}

/// Largest integer `k` with `k * grid_nm <= max_delta` (exact, `grid_nm > 0`).
#[inline]
pub(super) fn floor_grid_steps(max_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    max_delta.div_euclid(g) as i64
}

/// Smallest integer `k` with `k * grid_nm > lower_delta` (exact, `grid_nm > 0`).
#[inline]
pub(super) fn strict_ceil_grid_steps(lower_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (lower_delta.div_euclid(g) + 1) as i64
}

/// Largest integer `k` with `k * grid_nm < upper_delta` (exact, `grid_nm > 0`).
#[inline]
pub(super) fn strict_floor_grid_steps(upper_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (upper_delta - 1).div_euclid(g) as i64
}

/// Exact integer `Math.round(delta / grid_nm)` with JS half-toward-`+Infinity` tie-breaking.
#[inline]
pub(crate) fn round_grid_steps_i128(delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (2 * delta + g).div_euclid(2 * g) as i64
}

/// Exact `Math.round((delta_2x / 2) / grid_nm)` with JS half-toward-`+Infinity` tie-breaking.
#[inline]
pub(super) fn round_grid_steps_half_nm(delta_2x: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (delta_2x + g).div_euclid(2 * g) as i64
}

/// ECMAScript `Math.round(x)` semantics: rounds ties (`.5`) toward `+Infinity`.
#[inline]
fn js_round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

#[inline]
pub(super) fn ceil_grid_steps_f64(min_delta: f64, grid_nm: i64) -> i64 {
    let g = grid_nm as f64;
    let mut k = (min_delta / g).ceil() as i64;
    for _ in 0..4 {
        if (k as f64) * g < min_delta {
            k += 1;
        } else {
            break;
        }
    }
    for _ in 0..4 {
        if ((k - 1) as f64) * g >= min_delta {
            k -= 1;
        } else {
            break;
        }
    }
    k
}

#[inline]
pub(super) fn floor_grid_steps_f64(max_delta: f64, grid_nm: i64) -> i64 {
    let g = grid_nm as f64;
    let mut k = (max_delta / g).floor() as i64;
    for _ in 0..4 {
        if (k as f64) * g > max_delta {
            k -= 1;
        } else {
            break;
        }
    }
    for _ in 0..4 {
        if ((k + 1) as f64) * g <= max_delta {
            k += 1;
        } else {
            break;
        }
    }
    k
}

#[inline]
pub(super) fn round_grid_steps_f64(delta: f64, grid_nm: i64) -> i64 {
    js_round(delta / (grid_nm as f64)) as i64
}

/// Exact integer floor square root for all `u128` values (Rust 2021 compatible).
fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let bits = 128 - n.leading_zeros();
    let shift = (bits + 1) / 2;
    let mut x = if shift == 64 {
        u128::from(u64::MAX)
    } else {
        1u128 << shift
    };
    loop {
        let next = (x + n / x) >> 1;
        if next >= x {
            return x;
        }
        x = next;
    }
}

#[inline]
pub(super) fn dist_sq_i128(dx: i64, dy: i64) -> i128 {
    let x = i128::from(dx);
    let y = i128::from(dy);
    x * x + y * y
}

#[inline]
pub(crate) fn is_shorter(new_dx: i64, new_dy: i64, orig_dx: i64, orig_dy: i64) -> bool {
    dist_sq_i128(new_dx, new_dy) < dist_sq_i128(orig_dx, orig_dy)
}

#[inline]
pub(crate) fn within_reach(new_dx: i64, new_dy: i64, max_reach_nm: i64) -> bool {
    let max_u = max_reach_nm as u64;
    if new_dx.unsigned_abs() > max_u || new_dy.unsigned_abs() > max_u {
        return false;
    }
    let max_sq = i128::from(max_reach_nm) * i128::from(max_reach_nm);
    dist_sq_i128(new_dx, new_dy) <= max_sq
}

#[inline]
pub(super) fn compare_exact_dist(dx1: i64, dy1: i64, dx2: i64, dy2: i64) -> Ordering {
    dist_sq_i128(dx1, dy1).cmp(&dist_sq_i128(dx2, dy2))
}

/// Translates `b` by `(dx_nm, dy_nm)` in `i128` and returns `Some` iff within `usable`.
#[inline]
pub(super) fn translate_bounds_checked(
    b: BoundsNm,
    dx_nm: i128,
    dy_nm: i128,
    usable: BoundsNm,
) -> Option<BoundsNm> {
    let min_x = i128::from(b.min_x_nm) + dx_nm;
    let min_y = i128::from(b.min_y_nm) + dy_nm;
    let max_x = i128::from(b.max_x_nm) + dx_nm;
    let max_y = i128::from(b.max_y_nm) + dy_nm;
    if min_x >= i128::from(usable.min_x_nm)
        && max_x <= i128::from(usable.max_x_nm)
        && min_y >= i128::from(usable.min_y_nm)
        && max_y <= i128::from(usable.max_y_nm)
    {
        Some(BoundsNm {
            min_x_nm: min_x as i64,
            min_y_nm: min_y as i64,
            max_x_nm: max_x as i64,
            max_y_nm: max_y as i64,
        })
    } else {
        None
    }
}

#[inline]
pub(super) fn boxes_clear(a: BoundsNm, b: BoundsNm, gap_nm: i64) -> bool {
    let g = i128::from(gap_nm);
    i128::from(a.max_x_nm) + g <= i128::from(b.min_x_nm)
        || i128::from(b.max_x_nm) + g <= i128::from(a.min_x_nm)
        || i128::from(a.max_y_nm) + g <= i128::from(b.min_y_nm)
        || i128::from(b.max_y_nm) + g <= i128::from(a.min_y_nm)
}

#[inline]
pub(super) fn box_min_n(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.min_x_nm
    } else {
        b.min_y_nm
    }
}

#[inline]
pub(super) fn box_max_n(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.max_x_nm
    } else {
        b.max_y_nm
    }
}

#[inline]
pub(super) fn box_min_t(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.min_y_nm
    } else {
        b.min_x_nm
    }
}

#[inline]
pub(super) fn box_max_t(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.max_y_nm
    } else {
        b.max_x_nm
    }
}

#[inline]
pub(super) fn pt_n(p: PointNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        p.x_nm
    } else {
        p.y_nm
    }
}

#[inline]
pub(super) fn pt_t(p: PointNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        p.y_nm
    } else {
        p.x_nm
    }
}

#[inline]
pub(super) fn part_span_n(part: &PartInfo, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        part.width
    } else {
        part.height
    }
}

#[inline]
pub(super) fn part_span_t(part: &PartInfo, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        part.height
    } else {
        part.width
    }
}

#[inline]
pub(super) fn facing_edge(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        box_min_n(b, spec)
    } else {
        box_max_n(b, spec)
    }
}

#[inline]
pub(super) fn outer_edge(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        box_max_n(b, spec)
    } else {
        box_min_n(b, spec)
    }
}

#[inline]
pub(super) fn anchor_tier0_edge(anchor: BoundsNm, gap_nm: i64, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        box_max_n(anchor, spec) + gap_nm
    } else {
        box_min_n(anchor, spec) - gap_nm
    }
}

#[inline]
pub(super) fn k_n_from_facing_edge(part: &PartInfo, edge_nm: i128, grid_nm: i64, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        ceil_grid_steps(edge_nm - i128::from(box_min_n(part.bounds, spec)), grid_nm)
    } else {
        floor_grid_steps(edge_nm - i128::from(box_max_n(part.bounds, spec)), grid_nm)
    }
}

#[inline]
pub(super) fn k_n_from_outer_edge(part: &PartInfo, edge_nm: i128, grid_nm: i64, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        floor_grid_steps(edge_nm - i128::from(box_max_n(part.bounds, spec)), grid_nm)
    } else {
        ceil_grid_steps(edge_nm - i128::from(box_min_n(part.bounds, spec)), grid_nm)
    }
}

#[inline]
fn feasible_n_range(part: &PartInfo, spec: AxisSpec) -> Interval {
    if spec.horizontal_normal {
        Interval {
            min: part.feasible_min_kx,
            max: part.feasible_max_kx,
        }
    } else {
        Interval {
            min: part.feasible_min_ky,
            max: part.feasible_max_ky,
        }
    }
}

#[inline]
pub(super) fn feasible_t_range(part: &PartInfo, spec: AxisSpec) -> Interval {
    if spec.horizontal_normal {
        Interval {
            min: part.feasible_min_ky,
            max: part.feasible_max_ky,
        }
    } else {
        Interval {
            min: part.feasible_min_kx,
            max: part.feasible_max_kx,
        }
    }
}

pub(super) fn side_valid_n_range(
    part: &PartInfo,
    anchor: BoundsNm,
    gap_nm: i64,
    grid_nm: i64,
    spec: AxisSpec,
) -> Option<Interval> {
    let f = feasible_n_range(part, spec);
    let t0 = anchor_tier0_edge(anchor, gap_nm, spec);
    let k0 = k_n_from_facing_edge(part, i128::from(t0), grid_nm, spec);
    let (min, max) = if spec.normal_dir == 1 {
        (f.min.max(k0), f.max)
    } else {
        (f.min, f.max.min(k0))
    };
    if min <= max {
        Some(Interval { min, max })
    } else {
        None
    }
}

pub(super) fn exact_valid_tangent_range(
    part: &PartInfo,
    k_n: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    spec: AxisSpec,
) -> Option<Interval> {
    let new_dn = i128::from(pt_n(part.pin, spec)) + i128::from(k_n) * i128::from(grid_nm)
        - i128::from(pt_n(part.target, spec));
    let abs_dn = new_dn.abs();
    let max_reach = i128::from(max_reach_nm);
    if abs_dn > max_reach {
        return None;
    }

    let f_t = feasible_t_range(part, spec);
    let delta_to_target = i128::from(pt_t(part.target, spec)) - i128::from(pt_t(part.pin, spec));

    // Exact reach chord on tangent axis: new_dn^2 + dt^2 <= max_reach^2
    let new_dn_sq = new_dn * new_dn;
    let rem_reach_sq = max_reach * max_reach - new_dn_sq;
    if rem_reach_sq < 0 {
        return None;
    }
    let reach_span = isqrt_u128(rem_reach_sq as u128) as i128;
    let r_min = ceil_grid_steps(delta_to_target - reach_span, grid_nm);
    let r_max = floor_grid_steps(delta_to_target + reach_span, grid_nm);
    if r_min > r_max {
        return None;
    }

    // Exact strict shortening chord on tangent axis: new_dn^2 + dt^2 < orig_dist_sq
    let rem_short_sq = part.orig_dist_sq - new_dn_sq;
    if rem_short_sq <= 0 {
        return None;
    }
    let short_span = isqrt_u128((rem_short_sq - 1) as u128) as i128;
    let s_min = ceil_grid_steps(delta_to_target - short_span, grid_nm);
    let s_max = floor_grid_steps(delta_to_target + short_span, grid_nm);
    if s_min > s_max {
        return None;
    }

    let min = f_t.min.max(r_min).max(s_min);
    let max = f_t.max.min(r_max).min(s_max);
    if min <= max {
        Some(Interval { min, max })
    } else {
        None
    }
}

pub(super) fn compute_free_intervals(min_k: i64, max_k: i64, forbidden: &mut [Interval]) -> Vec<Interval> {
    if min_k > max_k {
        return Vec::new();
    }
    if forbidden.is_empty() {
        return vec![Interval {
            min: min_k,
            max: max_k,
        }];
    }

    forbidden.sort_unstable_by(|a, b| a.min.cmp(&b.min).then_with(|| a.max.cmp(&b.max)));

    let mut free = Vec::new();
    let mut cursor = i128::from(min_k);
    let max_k_128 = i128::from(max_k);
    for f in forbidden.iter() {
        let f_min = i128::from(f.min);
        let f_max = i128::from(f.max);
        if f_max < cursor {
            continue;
        }
        if f_min > max_k_128 {
            break;
        }
        if f_min > cursor {
            free.push(Interval {
                min: cursor as i64,
                max: (f_min - 1) as i64,
            });
        }
        if f_max + 1 > cursor {
            cursor = f_max + 1;
            if cursor > max_k_128 {
                break;
            }
        }
    }
    if cursor <= max_k_128 {
        free.push(Interval {
            min: cursor as i64,
            max: max_k,
        });
    }
    free
}

struct PavBlock {
    start: usize,
    end: usize,
    sum: f64,
    count: usize,
}

pub(super) fn solve_pav_1d(
    targets: &[f64],
    min_seps: &[f64],
    raw_lows: &[f64],
    raw_highs: &[f64],
) -> Option<Vec<f64>> {
    let m = targets.len();
    if m == 0 {
        return Some(Vec::new());
    }

    let mut prefix = vec![0.0; m];
    for i in 1..m {
        prefix[i] = prefix[i - 1] + min_seps[i - 1];
    }

    let mut z_lo = vec![0.0; m];
    let mut z_hi = vec![0.0; m];
    for i in 0..m {
        z_lo[i] = raw_lows[i] - prefix[i];
        z_hi[i] = raw_highs[i] - prefix[i];
    }
    for i in 1..m {
        if z_lo[i] < z_lo[i - 1] {
            z_lo[i] = z_lo[i - 1];
        }
    }
    for i in (0..m.saturating_sub(1)).rev() {
        if z_hi[i] > z_hi[i + 1] {
            z_hi[i] = z_hi[i + 1];
        }
    }
    for i in 0..m {
        if z_lo[i] > z_hi[i] {
            return None;
        }
    }

    // Unconstrained Pool Adjacent Violators
    let mut blocks: Vec<PavBlock> = Vec::with_capacity(m);
    for i in 0..m {
        blocks.push(PavBlock {
            start: i,
            end: i,
            sum: targets[i] - prefix[i],
            count: 1,
        });
        while blocks.len() >= 2 {
            let len = blocks.len();
            let top_sum = blocks[len - 1].sum;
            let top_count = blocks[len - 1].count;
            let top_end = blocks[len - 1].end;
            let prev = &mut blocks[len - 2];
            if prev.sum * (top_count as f64) > top_sum * (prev.count as f64) {
                prev.end = top_end;
                prev.sum += top_sum;
                prev.count += top_count;
                blocks.pop();
            } else {
                break;
            }
        }
    }

    let mut result = vec![0.0; m];
    for b in &blocks {
        let avg = b.sum / (b.count as f64);
        for i in b.start..=b.end {
            result[i] = avg.clamp(z_lo[i], z_hi[i]) + prefix[i];
        }
    }
    Some(result)
}
