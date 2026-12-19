#![forbid(unsafe_code)]

//! Experimental integer-nanometre translation solver. See README for the reference implementation.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::error::Error;
use std::fmt;

#[cfg(test)]
mod tests;

pub mod bus_plan;
pub mod clearance;
pub mod gnn;
pub mod length_match;
pub mod mna_spice;
pub mod pathfinder;
pub mod pcb_legalize;
pub mod relaxed;
pub mod router3d;
pub mod si_pi_audit;
pub mod voxel3d;

/// Axis-aligned bounding box in absolute board nanometres (`minXNm`, `minYNm`, `maxXNm`, `maxYNm`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BoundsNm {
    pub min_x_nm: i64,
    pub min_y_nm: i64,
    pub max_x_nm: i64,
    pub max_y_nm: i64,
}

/// 2D point in absolute board nanometres (`xNm`, `yNm`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PointNm {
    pub x_nm: i64,
    pub y_nm: i64,
}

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

/// Movable peripheral part tied to a fixed anchor pad.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peripheral {
    pub id: String,
    pub bounds: BoundsNm,
    /// Currently selected passive's pad tied to the anchor.
    pub pin: PointNm,
    /// Pad on the fixed anchor.
    pub target: PointNm,
}

/// Input problem for the peripheral translation solver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlacementProblem {
    /// Already inset from the board edge.
    pub usable: BoundsNm,
    pub anchor: BoundsNm,
    /// Fixed obstacles; does not include anchor or moving parts.
    pub obstacles: Vec<BoundsNm>,
    pub parts: Vec<Peripheral>,
    /// Minimum clearance, also from anchor.
    pub gap_nm: i64,
    pub grid_nm: i64,
    /// Maximum Euclidean target-to-pin distance after placement.
    pub max_reach_nm: i64,
}

/// Output translation for a placed peripheral (`id`, `dxNm`, `dyNm`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Translation {
    pub id: String,
    pub dx_nm: i64,
    pub dy_nm: i64,
}

/// Validation error returned by [`solve_peripherals`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SolverError {
    message: String,
}

impl SolverError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: format!("Peripheral solver: {}", message.into()),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for SolverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl Error for SolverError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Side {
    Left = 0,
    Right = 1,
    Bottom = 2,
    Top = 3,
}

#[derive(Debug, Clone, Copy)]
struct AxisSpec {
    side: Side,
    index: usize,
    horizontal_normal: bool,
    normal_dir: i64, // 1 or -1
}

#[derive(Debug, Clone)]
struct PartInfo {
    id: String,
    bounds: BoundsNm,
    pin: PointNm,
    target: PointNm,
    width: i64,
    height: i64,
    ref_span: i64,
    orig_dx: i64,
    orig_dy: i64,
    orig_dist_sq: i128,
    usable_min_kx: i64,
    usable_max_kx: i64,
    usable_min_ky: i64,
    usable_max_ky: i64,
    feasible_min_kx: i64,
    feasible_max_kx: i64,
    feasible_min_ky: i64,
    feasible_max_ky: i64,
    side_inward: [i64; 4],
    ranked_sides: [Side; 4],
    primary_side: Side,
    relevant_obstacles: Vec<BoundsNm>,
    can_possibly_place: bool,
}

#[derive(Debug, Clone, Copy)]
struct PlacedPart {
    part_idx: usize,
    side: Side,
    kx: i64,
    ky: i64,
    dx_nm: i64,
    dy_nm: i64,
    bounds: BoundsNm,
    pin_x: i64,
    pin_y: i64,
    dist: f64,
    tier_offset: i64,
    score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Interval {
    min: i64,
    max: i64,
}

#[derive(Debug, Clone, Copy)]
struct Budget {
    remaining: usize,
}

#[derive(Debug)]
struct SidePlanResult {
    placed: Vec<PlacedPart>,
    total_score: f64,
}

#[derive(Debug, Clone, Copy)]
struct FindOptions {
    preferred_tangent: Option<f64>,
    preferred_normal_edge: Option<i64>,
    side_rank_penalty: f64,
    stop_on_first: bool,
}

struct PreparedProblem {
    usable: BoundsNm,
    anchor: BoundsNm,
    parts: Vec<PartInfo>,
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
}

const MAX_ABS_NM: i64 = 100_000_000_000_000; // 1e14
const MAX_GRID_STEPS: i128 = 100_000_000_000_000; // 1e14
const MAX_ROWS_PER_SIDE: usize = 6;
const MAX_NORMAL_LINES: usize = 96;
const MAX_TIER_STEPS: i64 = 6;
const MAX_CANDIDATE_EVALS: usize = 80_000;
const PASS2_RESERVE_EVALS: usize = 12_000;

const AXIS_SPECS: [AxisSpec; 4] = [
    AxisSpec {
        side: Side::Left,
        index: 0,
        horizontal_normal: true,
        normal_dir: -1,
    },
    AxisSpec {
        side: Side::Right,
        index: 1,
        horizontal_normal: true,
        normal_dir: 1,
    },
    AxisSpec {
        side: Side::Bottom,
        index: 2,
        horizontal_normal: false,
        normal_dir: -1,
    },
    AxisSpec {
        side: Side::Top,
        index: 3,
        horizontal_normal: false,
        normal_dir: 1,
    },
];

#[inline]
fn spec_by_side(side: Side) -> AxisSpec {
    AXIS_SPECS[side as usize]
}

/// Matches JS `<` / `>` string comparison (UTF-16 code-unit order).
#[inline]
fn compare_id(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.as_bytes().cmp(b.as_bytes())
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

#[inline]
fn is_valid_coord(value: i64) -> bool {
    value.unsigned_abs() <= MAX_ABS_NM as u64
}

fn assert_bounds(b: BoundsNm, label: &str) -> Result<BoundsNm, SolverError> {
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

fn assert_point(p: PointNm, label: &str) -> Result<PointNm, SolverError> {
    if !is_valid_coord(p.x_nm) || !is_valid_coord(p.y_nm) {
        return Err(SolverError::new(format!("invalid {label}")));
    }
    Ok(p)
}

/// Smallest integer `k` with `k * grid_nm >= min_delta` (exact, `grid_nm > 0`).
#[inline]
fn ceil_grid_steps(min_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (min_delta + g - 1).div_euclid(g) as i64
}

/// Largest integer `k` with `k * grid_nm <= max_delta` (exact, `grid_nm > 0`).
#[inline]
fn floor_grid_steps(max_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    max_delta.div_euclid(g) as i64
}

/// Smallest integer `k` with `k * grid_nm > lower_delta` (exact, `grid_nm > 0`).
#[inline]
fn strict_ceil_grid_steps(lower_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (lower_delta.div_euclid(g) + 1) as i64
}

/// Largest integer `k` with `k * grid_nm < upper_delta` (exact, `grid_nm > 0`).
#[inline]
fn strict_floor_grid_steps(upper_delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (upper_delta - 1).div_euclid(g) as i64
}

/// Exact integer `Math.round(delta / grid_nm)` with JS half-toward-`+Infinity` tie-breaking.
#[inline]
fn round_grid_steps_i128(delta: i128, grid_nm: i64) -> i64 {
    let g = i128::from(grid_nm);
    (2 * delta + g).div_euclid(2 * g) as i64
}

/// Exact `Math.round((delta_2x / 2) / grid_nm)` with JS half-toward-`+Infinity` tie-breaking.
#[inline]
fn round_grid_steps_half_nm(delta_2x: i128, grid_nm: i64) -> i64 {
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
fn ceil_grid_steps_f64(min_delta: f64, grid_nm: i64) -> i64 {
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
fn floor_grid_steps_f64(max_delta: f64, grid_nm: i64) -> i64 {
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
fn round_grid_steps_f64(delta: f64, grid_nm: i64) -> i64 {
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
fn dist_sq_i128(dx: i64, dy: i64) -> i128 {
    let x = i128::from(dx);
    let y = i128::from(dy);
    x * x + y * y
}

#[inline]
fn is_shorter(new_dx: i64, new_dy: i64, orig_dx: i64, orig_dy: i64) -> bool {
    dist_sq_i128(new_dx, new_dy) < dist_sq_i128(orig_dx, orig_dy)
}

#[inline]
fn within_reach(new_dx: i64, new_dy: i64, max_reach_nm: i64) -> bool {
    let max_u = max_reach_nm as u64;
    if new_dx.unsigned_abs() > max_u || new_dy.unsigned_abs() > max_u {
        return false;
    }
    let max_sq = i128::from(max_reach_nm) * i128::from(max_reach_nm);
    dist_sq_i128(new_dx, new_dy) <= max_sq
}

#[inline]
fn compare_exact_dist(dx1: i64, dy1: i64, dx2: i64, dy2: i64) -> Ordering {
    dist_sq_i128(dx1, dy1).cmp(&dist_sq_i128(dx2, dy2))
}

/// Translates `b` by `(dx_nm, dy_nm)` in `i128` and returns `Some` iff within `usable`.
#[inline]
fn translate_bounds_checked(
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
fn boxes_clear(a: BoundsNm, b: BoundsNm, gap_nm: i64) -> bool {
    let g = i128::from(gap_nm);
    i128::from(a.max_x_nm) + g <= i128::from(b.min_x_nm)
        || i128::from(b.max_x_nm) + g <= i128::from(a.min_x_nm)
        || i128::from(a.max_y_nm) + g <= i128::from(b.min_y_nm)
        || i128::from(b.max_y_nm) + g <= i128::from(a.min_y_nm)
}

#[inline]
fn box_min_n(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.min_x_nm
    } else {
        b.min_y_nm
    }
}

#[inline]
fn box_max_n(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.max_x_nm
    } else {
        b.max_y_nm
    }
}

#[inline]
fn box_min_t(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.min_y_nm
    } else {
        b.min_x_nm
    }
}

#[inline]
fn box_max_t(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        b.max_y_nm
    } else {
        b.max_x_nm
    }
}

#[inline]
fn pt_n(p: PointNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        p.x_nm
    } else {
        p.y_nm
    }
}

#[inline]
fn pt_t(p: PointNm, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        p.y_nm
    } else {
        p.x_nm
    }
}

#[inline]
fn part_span_n(part: &PartInfo, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        part.width
    } else {
        part.height
    }
}

#[inline]
fn part_span_t(part: &PartInfo, spec: AxisSpec) -> i64 {
    if spec.horizontal_normal {
        part.height
    } else {
        part.width
    }
}

#[inline]
fn facing_edge(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        box_min_n(b, spec)
    } else {
        box_max_n(b, spec)
    }
}

#[inline]
fn outer_edge(b: BoundsNm, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        box_max_n(b, spec)
    } else {
        box_min_n(b, spec)
    }
}

#[inline]
fn anchor_tier0_edge(anchor: BoundsNm, gap_nm: i64, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        box_max_n(anchor, spec) + gap_nm
    } else {
        box_min_n(anchor, spec) - gap_nm
    }
}

#[inline]
fn k_n_from_facing_edge(part: &PartInfo, edge_nm: i128, grid_nm: i64, spec: AxisSpec) -> i64 {
    if spec.normal_dir == 1 {
        ceil_grid_steps(edge_nm - i128::from(box_min_n(part.bounds, spec)), grid_nm)
    } else {
        floor_grid_steps(edge_nm - i128::from(box_max_n(part.bounds, spec)), grid_nm)
    }
}

#[inline]
fn k_n_from_outer_edge(part: &PartInfo, edge_nm: i128, grid_nm: i64, spec: AxisSpec) -> i64 {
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
fn feasible_t_range(part: &PartInfo, spec: AxisSpec) -> Interval {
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

fn side_valid_n_range(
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

fn exact_valid_tangent_range(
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

fn compute_free_intervals(min_k: i64, max_k: i64, forbidden: &mut [Interval]) -> Vec<Interval> {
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

fn solve_pav_1d(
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

fn validate_and_prepare(problem: &PlacementProblem) -> Result<PreparedProblem, SolverError> {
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

fn compare_candidates(a: &PlacedPart, b: &PlacedPart, parts: &[PartInfo]) -> Ordering {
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
fn find_best_on_side(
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
fn try_direct_slot(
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
