//! Pure-safe-Rust BGA-to-BGA fixed-escape bus crossing & layer-assignment diagnostics (V3.2).
//!
//! Grounded in `arXiv:2610.35601v1` (*Crossing-Aware Planar BGA-to-BGA Bus Routing*)
//! and Wave-3 Stream 1 §3 (`diagnose_bus_window`):
//! - Zero external crates, `#![forbid(unsafe_code)]`, deterministic `O(K^2)` topological diagnostics.
//! - Computes exact inversion set `I`, Longest Increasing Subsequence `LIS(π)`, exact 2-layer
//!   same-side via lower bound `2 * (K - LIS(π))` (Lemma 1), 3-line crossing-order precedence
//!   constraints (`t_ij < t_ik`, etc.), per-lane conflict degrees, and differential chirality
//!   polarity-swap detection (`PolaritySwapRequired`).

pub use crate::router3d::{bus_plan_default_route_hints, bus_plan_to_route_hints};
use crate::{BoundsNm, PointNm};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BusReject {
    EmptyBus,
    DuplicateLaneId(String),
    InvalidPermutation(String),
    InsufficientLayers,
}

#[derive(Debug, Clone)]
pub struct BusLane {
    pub id: String,
    pub net: String,
    /// Ordered 0..K emission rank at source escape cut.
    pub start_rank: usize,
    /// Ordered 0..K arrival rank at destination escape cut.
    pub end_rank: usize,
    pub start_layer: i32,
    pub end_layer: i32,
    pub is_diff_pair: bool,
    /// True if P sits clockwise/left of N along the forward bus axis at source escape.
    pub start_polarity_cw: bool,
    /// True if P sits clockwise/left of N along the forward bus axis at destination escape.
    pub end_polarity_cw: bool,
}

/// Ordered crossing pair `(lane_a_rank, lane_b_rank)` with `lane_a_rank < lane_b_rank`
/// whose destination ranks invert (`end_a > end_b`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct InversionPair {
    pub i: usize,
    pub j: usize,
}

/// Strict crossing-order precedence `earlier` must occur before `later` along the bus trunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CrossingPrecedence {
    pub earlier: InversionPair,
    pub later: InversionPair,
}

/// Disjunctive 3-line crossing constraint for a full-inversion triple `i < j < m`
/// (`pi[i] > pi[j] > pi[m]`): the outer crossing `middle = (i, m)` MUST occur strictly
/// between `outer_a = (i, j)` and `outer_b = (j, m)` (either `outer_a < middle < outer_b`
/// or `outer_b < middle < outer_a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MiddleCrossingDisjunction {
    pub middle: InversionPair,
    pub outer_a: InversionPair,
    pub outer_b: InversionPair,
}

#[derive(Debug, Clone)]
pub struct BusCrossingDiagnosis {
    pub lane_count: usize,
    /// Destination permutation `pi[start_rank] = end_rank`.
    pub permutation: Vec<usize>,
    /// All inversion pairs `i < j` with `pi[i] > pi[j]`.
    pub inversions: Vec<InversionPair>,
    /// Length of the Longest Increasing Subsequence of `pi`.
    pub lis_length: usize,
    /// True iff all lanes start and end on the exact same copper layer.
    pub all_same_side: bool,
    /// Exact Lemma 1 lower bound `2 * (K - LIS(pi))` on 2-layer same-side via count (None if mixed layers).
    pub two_layer_same_side_via_lower_bound: Option<usize>,
    /// Mandatory partial-order constraints between shared-lane crossings (2610.35601v1 §3).
    pub mandatory_precedences: Vec<CrossingPrecedence>,
    /// Disjunctive betweenness constraints for full-inversion triples (`i < j < m` all inverted).
    pub disjunctive_triples: Vec<MiddleCrossingDisjunction>,
    /// Number of inversions involving each lane (`lane_id -> conflict_count`).
    pub conflict_degree_by_lane: BTreeMap<String, usize>,
    /// Differential lanes whose chirality flips (`start_polarity_cw != end_polarity_cw`) and
    /// therefore require an explicit staggered dual-via polarity swap (never net swapping!).
    pub polarity_swap_required: Vec<String>,
    /// Lanes that belong to a maximum planar (non-crossing) LIS subset and can remain on the primary layer.
    pub planar_backbone_lanes: Vec<String>,
}

/// Compute exact Longest Increasing Subsequence indices of `perm` deterministically (`O(K log K)`).
fn lis_indices(perm: &[usize]) -> Vec<usize> {
    let n = perm.len();
    if n == 0 {
        return vec![];
    }
    let mut tails_val: Vec<usize> = Vec::new();
    let mut tails_idx: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; n];

    for (i, &v) in perm.iter().enumerate() {
        let pos = tails_val.partition_point(|&x| x < v);
        if pos > 0 {
            prev[i] = Some(tails_idx[pos - 1]);
        }
        if pos == tails_val.len() {
            tails_val.push(v);
            tails_idx.push(i);
        } else {
            tails_val[pos] = v;
            tails_idx[pos] = i;
        }
    }

    let mut out = Vec::with_capacity(tails_idx.len());
    let mut cur = tails_idx.last().copied();
    while let Some(idx) = cur {
        out.push(idx);
        cur = prev[idx];
    }
    out.reverse();
    out
}

/// Diagnose a fixed-escape BGA-to-BGA bus window in `O(K^2)` / `O(K^3)` (small local bus `K <= 128`).
pub fn diagnose_bus_window(
    lanes: &[BusLane],
    available_layers: &[i32],
) -> Result<BusCrossingDiagnosis, BusReject> {
    if lanes.is_empty() {
        return Err(BusReject::EmptyBus);
    }
    if available_layers.is_empty() {
        return Err(BusReject::InsufficientLayers);
    }
    let k = lanes.len();
    let mut seen_ids = BTreeSet::new();
    let mut seen_start = vec![false; k];
    let mut seen_end = vec![false; k];
    let mut by_start: Vec<Option<&BusLane>> = vec![None; k];

    for lane in lanes {
        if !seen_ids.insert(lane.id.as_str()) {
            return Err(BusReject::DuplicateLaneId(lane.id.clone()));
        }
        if lane.start_rank >= k || lane.end_rank >= k {
            return Err(BusReject::InvalidPermutation(format!(
                "lane {} rank out of 0..{} bounds",
                lane.id, k
            )));
        }
        if seen_start[lane.start_rank] || seen_end[lane.end_rank] {
            return Err(BusReject::InvalidPermutation(format!(
                "duplicate start/end rank on lane {}",
                lane.id
            )));
        }
        seen_start[lane.start_rank] = true;
        seen_end[lane.end_rank] = true;
        by_start[lane.start_rank] = Some(lane);
    }

    let ordered: Vec<&BusLane> = by_start.into_iter().map(|o| o.unwrap()).collect();
    let permutation: Vec<usize> = ordered.iter().map(|l| l.end_rank).collect();

    let mut inversions = Vec::new();
    let mut inv_set = BTreeSet::new();
    let mut conflict_degree_by_lane: BTreeMap<String, usize> =
        ordered.iter().map(|l| (l.id.clone(), 0usize)).collect();

    for i in 0..k {
        for j in (i + 1)..k {
            if permutation[i] > permutation[j] {
                let p = InversionPair { i, j };
                inversions.push(p);
                inv_set.insert(p);
                *conflict_degree_by_lane.get_mut(&ordered[i].id).unwrap() += 1;
                *conflict_degree_by_lane.get_mut(&ordered[j].id).unwrap() += 1;
            }
        }
    }

    // Extract mandatory 3-line crossing-order precedences (2610.35601v1 §3):
    // For i < j < m:
    // - If ONLY (i,j) and (i,m) invert (and (j,m) does NOT) -> t_{i,j} < t_{i,m}
    // - If ONLY (i,m) and (j,m) invert (and (i,j) does NOT) -> t_{j,m} < t_{i,m}
    let mut prec_set = BTreeSet::new();
    let mut disj_set = BTreeSet::new();
    for i in 0..k {
        for j in (i + 1)..k {
            for m in (j + 1)..k {
                let ij = inv_set.contains(&InversionPair { i, j });
                let im = inv_set.contains(&InversionPair { i, j: m });
                let jm = inv_set.contains(&InversionPair { i: j, j: m });
                if ij && im && !jm {
                    prec_set.insert(CrossingPrecedence {
                        earlier: InversionPair { i, j },
                        later: InversionPair { i, j: m },
                    });
                } else if !ij && im && jm {
                    prec_set.insert(CrossingPrecedence {
                        earlier: InversionPair { i: j, j: m },
                        later: InversionPair { i, j: m },
                    });
                } else if ij && im && jm {
                    disj_set.insert(MiddleCrossingDisjunction {
                        middle: InversionPair { i, j: m },
                        outer_a: InversionPair { i, j },
                        outer_b: InversionPair { i: j, j: m },
                    });
                }
            }
        }
    }
    let mandatory_precedences: Vec<CrossingPrecedence> = prec_set.into_iter().collect();
    let disjunctive_triples: Vec<MiddleCrossingDisjunction> = disj_set.into_iter().collect();

    let lis_idx = lis_indices(&permutation);
    let lis_length = lis_idx.len();
    let planar_backbone_lanes: Vec<String> = lis_idx.iter().map(|&idx| ordered[idx].id.clone()).collect();

    let first_layer = ordered[0].start_layer;
    let all_same_side = ordered
        .iter()
        .all(|l| l.start_layer == first_layer && l.end_layer == first_layer);
    let two_layer_same_side_via_lower_bound = if all_same_side && available_layers.len() >= 2 {
        Some(2 * (k - lis_length))
    } else if all_same_side && inversions.is_empty() {
        Some(0)
    } else {
        None
    };

    let polarity_swap_required: Vec<String> = ordered
        .iter()
        .filter(|l| l.is_diff_pair && l.start_polarity_cw != l.end_polarity_cw)
        .map(|l| l.id.clone())
        .collect();

    Ok(BusCrossingDiagnosis {
        lane_count: k,
        permutation,
        inversions,
        lis_length,
        all_same_side,
        two_layer_same_side_via_lower_bound,
        mandatory_precedences,
        disjunctive_triples,
        conflict_degree_by_lane,
        polarity_swap_required,
        planar_backbone_lanes,
    })
}

// ============================================================================
// Deep #1 V2: Pure-Safe-Rust BGA Multi-Layer Crossing & Via Planner
// ============================================================================

pub const MAX_BUS_PLAN_LANES: usize = 32;
pub const Q30_ONE: i64 = 1_073_741_824;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AxisQ30 {
    pub dir_x_q30: i64,
    pub dir_y_q30: i64,
    pub normal_x_q30: i64,
    pub normal_y_q30: i64,
}

impl AxisQ30 {
    pub const fn horizontal_pos_x() -> Self {
        Self {
            dir_x_q30: Q30_ONE,
            dir_y_q30: 0,
            normal_x_q30: 0,
            normal_y_q30: Q30_ONE,
        }
    }

    pub const fn vertical_pos_y() -> Self {
        Self {
            dir_x_q30: 0,
            dir_y_q30: Q30_ONE,
            normal_x_q30: -Q30_ONE,
            normal_y_q30: 0,
        }
    }

    pub fn validate(&self) -> Result<(), BusPlanError> {
        let q = i128::from(Q30_ONE);
        let q2 = q * q;
        let dx = i128::from(self.dir_x_q30);
        let dy = i128::from(self.dir_y_q30);
        let nx = i128::from(self.normal_x_q30);
        let ny = i128::from(self.normal_y_q30);
        let d2 = dx * dx + dy * dy;
        let n2 = nx * nx + ny * ny;
        let dot = (dx * nx + dy * ny).abs();
        let tol = q2 / 50; // 2% tolerance
        if (d2 - q2).abs() > tol || (n2 - q2).abs() > tol || dot > tol {
            return Err(BusPlanError::InvalidFrame(
                "AxisQ30 direction/normal must be approximately unit orthonormal".into(),
            ));
        }
        Ok(())
    }

    pub fn project_point(
        &self,
        origin: PointNm,
        u_nm: i64,
        offset_nm: i64,
    ) -> Result<PointNm, BusPlanError> {
        let q = i128::from(Q30_ONE);
        let half = q / 2;
        let round_div = |num: i128| -> Result<i64, BusPlanError> {
            let shifted = if num >= 0 { num + half } else { num - half };
            i64::try_from(shifted / q).map_err(|_| BusPlanError::GeometryOverflow)
        };
        let u = i128::from(u_nm);
        let off = i128::from(offset_nm);
        let rx = round_div(u * i128::from(self.dir_x_q30) + off * i128::from(self.normal_x_q30))?;
        let ry = round_div(u * i128::from(self.dir_y_q30) + off * i128::from(self.normal_y_q30))?;
        let x_nm = origin.x_nm.checked_add(rx).ok_or(BusPlanError::GeometryOverflow)?;
        let y_nm = origin.y_nm.checked_add(ry).ok_or(BusPlanError::GeometryOverflow)?;
        Ok(PointNm { x_nm, y_nm })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BusFrameSpec {
    pub origin: PointNm,
    pub axis: AxisQ30,
    pub u_min_nm: i64,
    pub u_max_nm: i64,
    /// Along-path planning grid G = p/5 (Haas: 50_400 nm).
    pub grid_nm: i64,
    /// Fine router grid g (Haas: 25_000 nm).
    pub router_grid_nm: i64,
    pub lane_pitch_nm: i64,
    pub lane_width_nm: i64,
    pub clearance_nm: i64,
    pub pair_pitch_nm: i64,
    pub via_diameter_nm: i64,
    pub via_hole_nm: i64,
    /// Neighbor-lane via center gap v_v = d + clr + g (Haas: 380_000 nm).
    pub via_center_gap_nm: i64,
    /// Same-lane consecutive via spacing D_v (Haas: 650_000 nm; crossing half-width h = D_v / 2).
    pub same_lane_via_gap_nm: i64,
    pub source_escape_band_nm: i64,
    pub destination_end_margin_nm: i64,
}

impl BusFrameSpec {
    pub fn haas_default(u_max_nm: i64) -> Self {
        Self {
            origin: PointNm { x_nm: 0, y_nm: 0 },
            axis: AxisQ30::horizontal_pos_x(),
            u_min_nm: 0,
            u_max_nm,
            grid_nm: 50_400,
            router_grid_nm: 25_000,
            lane_pitch_nm: 252_000,
            lane_width_nm: 127_000,
            clearance_nm: 105_000,
            pair_pitch_nm: 252_000,
            via_diameter_nm: 250_000,
            via_hole_nm: 150_000,
            via_center_gap_nm: 380_000,
            same_lane_via_gap_nm: 650_000,
            source_escape_band_nm: 650_000,
            destination_end_margin_nm: 650_000,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CrossingWindowNm {
    pub i: usize,
    pub j: usize,
    pub u_lo_nm: i64,
    pub u_hi_nm: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayerTransitionRule {
    pub max_changes_per_lane: usize,
    pub global_allowed_layer_mask: u64,
    pub via_keepout: Vec<BoundsNm>,
}

#[derive(Debug, Clone)]
pub struct BusPlanLane {
    pub base: BusLane,
    /// Bit `k` corresponds to `available_layers[k]`; 0 inherits `global_allowed_layer_mask`.
    pub allowed_layer_mask: u64,
}

#[derive(Debug, Clone)]
pub struct BusPlanRequest {
    pub lanes: Vec<BusPlanLane>,
    pub available_layers: Vec<i32>,
    pub frame: BusFrameSpec,
    pub crossing_windows: Vec<CrossingWindowNm>,
    pub fixed_keepouts: Vec<(i32, BoundsNm)>,
    pub transition: LayerTransitionRule,
    pub max_crossing_states: usize,
    pub max_layer_states: usize,
    pub max_backbone_candidates: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerRun {
    pub u_lo_nm: i64,
    pub u_hi_nm: i64,
    pub offset_nm: i64,
    pub layer: i32,
    pub corridor_bounds: BoundsNm,
}
pub type LayerRunV2 = LayerRun;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlannedCrossing {
    pub pair: InversionPair,
    pub u_nm: i64,
    pub static_lane: usize,
    pub moving_lane: usize,
    pub layer_i: i32,
    pub layer_j: i32,
}
pub type PlannedCrossingV2 = PlannedCrossing;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViaAnchor {
    pub lane_index: usize,
    pub ordinal: usize,
    pub u_nm: i64,
    pub x_nm: i64,
    pub y_nm: i64,
    pub from_layer: i32,
    pub to_layer: i32,
    pub radius_nm: i64,
    pub pair_barrel_offset_nm: i64,
    pub hard: bool,
}

#[derive(Debug, Clone)]
pub struct PlannedLane {
    pub lane_index: usize,
    pub lane_id: String,
    pub net: String,
    pub backbone: bool,
    pub allowed_layer_mask: u64,
    pub runs: Vec<LayerRun>,
    pub via_indices: Vec<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanObjective {
    pub layer_changes: usize,
    pub physical_barrels: usize,
    pub over_two_via_charge: usize,
    pub soft_cut_charge: usize,
    pub lower_bound_vias: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchStats {
    pub crossing_states: usize,
    pub layer_states: usize,
    pub via_candidates: usize,
    pub backtracks: usize,
}

#[derive(Debug, Clone)]
pub struct BusLayerPlan {
    pub frame: BusFrameSpec,
    pub permutation: Vec<usize>,
    pub planar_backbone: Vec<usize>,
    pub crossings: Vec<PlannedCrossing>,
    pub lanes: Vec<PlannedLane>,
    pub vias: Vec<ViaAnchor>,
    pub objective: PlanObjective,
    pub stats: SearchStats,
    pub optimality_proved: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BusPlanError {
    EmptyBus,
    TooManyLanes { count: usize, max: usize },
    InvalidFrame(String),
    InvalidPermutation(String),
    UnsupportedLayer(i32),
    NoCrossingOrder,
    NoLayerAssignment,
    NoViaRoom { lane: usize, ordinal: usize },
    NoFourLayerPlan,
    BudgetExceeded { phase: &'static str, states: usize },
    GeometryOverflow,
}

/// Exact Papi convex-order prefix validator for symmetric group reduced words.
/// `prefix` is a valid reduced-word prefix of `permutation` iff:
/// 1) `permutation` is a valid permutation of `0..K`,
/// 2) every pair `(i, j)` in `prefix` satisfies `i < j < K` and `permutation[i] > permutation[j]` (no duplicates),
/// 3) for every triple `0 <= i < j < m < K`:
///    - closed: `(i,j) in P && (j,m) in P => (i,m) in P`
///    - co-closed: `(i,m) in P => (i,j) in P || (j,m) in P`.
pub fn is_valid_inversion_prefix(prefix: &[InversionPair], permutation: &[usize]) -> bool {
    let k = permutation.len();
    let mut seen_perm = vec![false; k];
    for &v in permutation {
        if v >= k || seen_perm[v] {
            return false;
        }
        seen_perm[v] = true;
    }
    let mut pset = BTreeSet::new();
    for &p in prefix {
        if p.i >= p.j || p.j >= k || permutation[p.i] <= permutation[p.j] {
            return false;
        }
        if !pset.insert(p) {
            return false;
        }
    }
    for i in 0..k {
        for j in (i + 1)..k {
            for m in (j + 1)..k {
                let ij = pset.contains(&InversionPair { i, j });
                let jm = pset.contains(&InversionPair { i: j, j: m });
                let im = pset.contains(&InversionPair { i, j: m });
                if ij && jm && !im {
                    return false;
                }
                if im && !ij && !jm {
                    return false;
                }
            }
        }
    }
    true
}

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

#[inline]
fn ceil_div_i64(a: i64, b: i64) -> i64 {
    debug_assert!(b > 0);
    let q = a / b;
    let r = a % b;
    if r > 0 { q + 1 } else { q }
}

#[inline]
fn floor_div_i64(a: i64, b: i64) -> i64 {
    debug_assert!(b > 0);
    let q = a / b;
    let r = a % b;
    if r < 0 { q - 1 } else { q }
}

#[inline]
fn ceil_grid(v: i64, g: i64) -> i64 {
    ceil_div_i64(v, g) * g
}

#[inline]
fn disk_hits_box(pt: PointNm, radius_nm: i64, b: BoundsNm) -> bool {
    let cx = pt.x_nm.clamp(b.min_x_nm, b.max_x_nm);
    let cy = pt.y_nm.clamp(b.min_y_nm, b.max_y_nm);
    let dx = i128::from(pt.x_nm) - i128::from(cx);
    let dy = i128::from(pt.y_nm) - i128::from(cy);
    let r = i128::from(radius_nm.max(0));
    dx * dx + dy * dy < r * r
}

#[derive(Debug, Clone)]
struct NormalizedLane {
    base: BusLane,
    start_lidx: usize,
    end_lidx: usize,
    allowed_mask: u64,
    needs_pol_swap: bool,
}

fn slot_offsets_for_order(order: &[usize], lanes: &[NormalizedLane], frame: &BusFrameSpec) -> Vec<i64> {
    let mut offsets = vec![0i64; lanes.len()];
    let mut cur = 0i64;
    for (slot_idx, &lidx) in order.iter().enumerate() {
        if slot_idx > 0 {
            cur += frame.lane_pitch_nm;
        }
        if lanes[lidx].base.is_diff_pair {
            offsets[lidx] = cur + frame.pair_pitch_nm / 2;
            cur += frame.pair_pitch_nm;
        } else {
            offsets[lidx] = cur;
        }
    }
    offsets
}

fn diff_barrel_stagger_nm(frame: &BusFrameSpec, is_pol_swap: bool) -> i64 {
    let g = frame.router_grid_nm.max(1);
    let vv = i128::from(frame.via_center_gap_nm.max(1));
    let raw = if is_pol_swap {
        frame.via_center_gap_nm
    } else {
        let pp = i128::from(frame.pair_pitch_nm.max(0));
        if vv <= pp {
            0
        } else {
            let diff_sq = (vv * vv - pp * pp) as u128;
            let r = isqrt_floor_u128(diff_sq);
            let need = if r * r == diff_sq { r } else { r + 1 };
            need as i64
        }
    };
    ceil_grid(raw, g)
}

fn via_barrel_points(
    frame: &BusFrameSpec,
    u_nm: i64,
    offset_nm: i64,
    is_diff_pair: bool,
    is_pol_swap: bool,
) -> Result<(PointNm, Vec<PointNm>, i64), BusPlanError> {
    let center = frame.axis.project_point(frame.origin, u_nm, offset_nm)?;
    if !is_diff_pair {
        return Ok((center, vec![center], 0));
    }
    let du = diff_barrel_stagger_nm(frame, is_pol_swap);
    let half_du = du / 2;
    if is_pol_swap {
        let p0 = frame.axis.project_point(frame.origin, u_nm - half_du, offset_nm)?;
        let p1 = frame.axis.project_point(frame.origin, u_nm + (du - half_du), offset_nm)?;
        Ok((center, vec![p0, p1], du))
    } else {
        let half_p = frame.pair_pitch_nm / 2;
        let p0 = frame.axis.project_point(frame.origin, u_nm - half_du, offset_nm - half_p)?;
        let p1 = frame.axis.project_point(frame.origin, u_nm + (du - half_du), offset_nm + (frame.pair_pitch_nm - half_p))?;
        Ok((center, vec![p0, p1], du))
    }
}

fn via_position_clear_of_keepouts(
    barrels: &[PointNm],
    req: &BusPlanRequest,
) -> bool {
    let via_r = req.frame.via_diameter_nm / 2;
    let fixed_r = via_r + req.frame.clearance_nm;
    for &pt in barrels {
        for &kb in &req.transition.via_keepout {
            if disk_hits_box(pt, via_r, kb) {
                return false;
            }
        }
        for &(_, kb) in &req.fixed_keepouts {
            if disk_hits_box(pt, fixed_r, kb) {
                return false;
            }
        }
    }
    true
}

fn interval_has_legal_via_u(
    u_lo: i64,
    u_hi: i64,
    offset_nm: i64,
    is_diff_pair: bool,
    req: &BusPlanRequest,
) -> bool {
    if u_lo > u_hi {
        return false;
    }
    let g = req.frame.grid_nm.max(1);
    let mut u = ceil_grid(u_lo, g);
    if u > u_hi {
        // Test endpoints directly when interval narrower than one planning grid step
        for cand in [u_lo, u_hi] {
            if let Ok((_, barrels, _)) = via_barrel_points(&req.frame, cand, offset_nm, is_diff_pair, false) {
                if via_position_clear_of_keepouts(&barrels, req) {
                    return true;
                }
            }
        }
        return false;
    }
    while u <= u_hi {
        if let Ok((_, barrels, _)) = via_barrel_points(&req.frame, u, offset_nm, is_diff_pair, false) {
            if via_position_clear_of_keepouts(&barrels, req) {
                return true;
            }
        }
        u += g;
    }
    false
}

#[derive(Debug, Clone)]
struct ViaJob {
    lane: usize,
    ordinal: usize,
    from_lidx: usize,
    to_lidx: usize,
    is_pol_swap: bool,
    offset_nm: i64,
    rank_in_gap: usize,
}

#[allow(clippy::too_many_arguments)]
fn schedule_crossings_and_vias(
    word: &[InversionPair],
    win_bounds: &[(i64, i64)],
    gap_ranks: &[Vec<usize>],
    gap_offsets: &[Vec<i64>],
    lane_events: &[Vec<usize>],
    event_colors: &[Vec<usize>],
    lanes: &[NormalizedLane],
    req: &BusPlanRequest,
    lower_bound_vias: usize,
    stats: &mut SearchStats,
) -> Result<BusLayerPlan, BusPlanError> {
    let k = lanes.len();
    let m = word.len();
    let g = req.frame.grid_nm;
    let h_base = req.frame.same_lane_via_gap_nm / 2;
    let u_via_min = req.frame.u_min_nm + req.frame.source_escape_band_nm;
    let u_via_max = req.frame.u_max_nm - req.frame.destination_end_margin_nm;

    // Build via jobs and per-lane ordered timeline items (node indices: 0..m = crossings, m..m+V = vias)
    let mut via_jobs: Vec<ViaJob> = Vec::new();
    let mut lane_via_nodes: Vec<Vec<usize>> = vec![Vec::new(); k];
    // For each lane, store (node_id, is_via, crossing_idx_opt)
    let mut lane_timeline: Vec<Vec<(usize, bool)>> = vec![Vec::new(); k];

    for l in 0..k {
        let nl = &lanes[l];
        let evs = &lane_events[l];
        let cols = &event_colors[l];
        let mut cur_col = nl.start_lidx;
        let mut ord = 0usize;
        let mut swapped = false;

        if evs.is_empty() {
            if nl.start_lidx != nl.end_lidx {
                let vid = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: ord,
                    from_lidx: nl.start_lidx,
                    to_lidx: nl.end_lidx,
                    is_pol_swap: nl.needs_pol_swap,
                    offset_nm: gap_offsets[l][0],
                    rank_in_gap: gap_ranks[l][0],
                });
                lane_via_nodes[l].push(vid);
                lane_timeline[l].push((vid, true));
            } else if nl.needs_pol_swap {
                let alt = (0..req.available_layers.len())
                    .find(|&c| c != nl.start_lidx && (nl.allowed_mask & (1u64 << c)) != 0)
                    .ok_or(BusPlanError::NoLayerAssignment)?;
                let v0 = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: 0,
                    from_lidx: nl.start_lidx,
                    to_lidx: alt,
                    is_pol_swap: true,
                    offset_nm: gap_offsets[l][0],
                    rank_in_gap: gap_ranks[l][0],
                });
                let v1 = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: 1,
                    from_lidx: alt,
                    to_lidx: nl.end_lidx,
                    is_pol_swap: false,
                    offset_nm: gap_offsets[l][0],
                    rank_in_gap: gap_ranks[l][0],
                });
                lane_via_nodes[l].push(v0);
                lane_via_nodes[l].push(v1);
                lane_timeline[l].push((v0, true));
                lane_timeline[l].push((v1, true));
            }
            continue;
        }

        for (ei, &cross_idx) in evs.iter().enumerate() {
            let target_col = cols[ei];
            if target_col != cur_col {
                let is_ps = nl.needs_pol_swap && !swapped;
                if is_ps {
                    swapped = true;
                }
                let vid = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: ord,
                    from_lidx: cur_col,
                    to_lidx: target_col,
                    is_pol_swap: is_ps,
                    offset_nm: gap_offsets[l][ei],
                    rank_in_gap: gap_ranks[l][ei],
                });
                ord += 1;
                lane_via_nodes[l].push(vid);
                lane_timeline[l].push((vid, true));
                cur_col = target_col;
            }
            lane_timeline[l].push((cross_idx, false));
        }
        if nl.end_lidx != cur_col {
            let is_ps = nl.needs_pol_swap && !swapped;
            if is_ps {
                swapped = true;
            }
            let vid = m + via_jobs.len();
            via_jobs.push(ViaJob {
                lane: l,
                ordinal: ord,
                from_lidx: cur_col,
                to_lidx: nl.end_lidx,
                is_pol_swap: is_ps,
                offset_nm: gap_offsets[l][evs.len()],
                rank_in_gap: gap_ranks[l][evs.len()],
            });
            lane_via_nodes[l].push(vid);
            lane_timeline[l].push((vid, true));
        }
        if nl.needs_pol_swap && !swapped {
            // Polarity swap requires an explicit extra dive even if crossings stayed on start layer
            let alt = (0..req.available_layers.len())
                .find(|&c| c != nl.end_lidx && (nl.allowed_mask & (1u64 << c)) != 0)
                .ok_or(BusPlanError::NoLayerAssignment)?;
            let last_gap = evs.len();
            let v0 = m + via_jobs.len();
            via_jobs.push(ViaJob {
                lane: l,
                ordinal: ord,
                from_lidx: nl.end_lidx,
                to_lidx: alt,
                is_pol_swap: true,
                offset_nm: gap_offsets[l][last_gap],
                rank_in_gap: gap_ranks[l][last_gap],
            });
            let v1 = m + via_jobs.len();
            via_jobs.push(ViaJob {
                lane: l,
                ordinal: ord + 1,
                from_lidx: alt,
                to_lidx: nl.end_lidx,
                is_pol_swap: false,
                offset_nm: gap_offsets[l][last_gap],
                rank_in_gap: gap_ranks[l][last_gap],
            });
            lane_via_nodes[l].push(v0);
            lane_via_nodes[l].push(v1);
            lane_timeline[l].push((v0, true));
            lane_timeline[l].push((v1, true));
        }
    }

    let n_nodes = m + via_jobs.len();
    let mut lb = vec![0i64; n_nodes];
    let mut ub = vec![0i64; n_nodes];
    for t in 0..m {
        lb[t] = win_bounds[t].0;
        ub[t] = win_bounds[t].1;
    }
    for vi in 0..via_jobs.len() {
        lb[m + vi] = u_via_min;
        ub[m + vi] = u_via_max;
    }

    let mut edges_fwd: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n_nodes];
    let mut edges_rev: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n_nodes];
    let mut indeg = vec![0usize; n_nodes];
    let mut add_edge = |u: usize, v: usize, sep: i64| {
        edges_fwd[u].push((v, sep));
        edges_rev[v].push((u, sep));
        indeg[v] += 1;
    };

    for l in 0..k {
        let tl = &lane_timeline[l];
        for w in tl.windows(2) {
            let (u, u_via) = w[0];
            let (v, v_via) = w[1];
            let sep = match (u_via, v_via) {
                (false, false) => 2 * g, // Haas steep turn 2G
                (true, false) => {
                    let p = word[v];
                    let extra = if lanes[p.i].base.is_diff_pair || lanes[p.j].base.is_diff_pair {
                        req.frame.pair_pitch_nm
                    } else {
                        0
                    };
                    h_base + extra
                }
                (false, true) => {
                    let p = word[u];
                    let extra = if lanes[p.i].base.is_diff_pair || lanes[p.j].base.is_diff_pair {
                        req.frame.pair_pitch_nm
                    } else {
                        0
                    };
                    h_base + extra
                }
                (true, true) => {
                    req.frame.same_lane_via_gap_nm
                        + if lanes[l].base.is_diff_pair { req.frame.pair_pitch_nm } else { 0 }
                }
            };
            add_edge(u, v, sep);
        }
        let dv_lane = req.frame.same_lane_via_gap_nm
            + if lanes[l].base.is_diff_pair { req.frame.pair_pitch_nm } else { 0 };
        for w in lane_via_nodes[l].windows(2) {
            add_edge(w[0], w[1], dv_lane);
        }
    }

    // Kahn topological order of the 1D difference-constraint DAG
    let mut q = std::collections::VecDeque::new();
    let mut topo_depth = vec![0usize; n_nodes];
    for i in 0..n_nodes {
        if indeg[i] == 0 {
            q.push_back(i);
        }
    }
    let mut topo = Vec::with_capacity(n_nodes);
    while let Some(u) = q.pop_front() {
        topo.push(u);
        for &(v, _) in &edges_fwd[u] {
            topo_depth[v] = topo_depth[v].max(topo_depth[u] + 1);
            indeg[v] -= 1;
            if indeg[v] == 0 {
                q.push_back(v);
            }
        }
    }
    if topo.len() != n_nodes {
        return Err(BusPlanError::NoCrossingOrder);
    }

    let tighten = |lb: &mut [i64], ub: &mut [i64]| -> Result<(), BusPlanError> {
        for &u in &topo {
            for &(v, sep) in &edges_fwd[u] {
                lb[v] = lb[v].max(lb[u].saturating_add(sep));
            }
        }
        for &v in topo.iter().rev() {
            for &(u, sep) in &edges_rev[v] {
                ub[u] = ub[u].min(ub[v].saturating_sub(sep));
            }
        }
        for vi in 0..via_jobs.len() {
            if lb[m + vi] > ub[m + vi] {
                return Err(BusPlanError::NoViaRoom {
                    lane: via_jobs[vi].lane,
                    ordinal: via_jobs[vi].ordinal,
                });
            }
        }
        for t in 0..m {
            if lb[t] > ub[t] {
                return Err(BusPlanError::NoCrossingOrder);
            }
        }
        Ok(())
    };

    tighten(&mut lb, &mut ub)?;

    // Place vias in topological / even-odd staggered column order
    let mut via_order: Vec<usize> = (0..via_jobs.len()).collect();
    via_order.sort_by_key(|&vi| {
        let j = &via_jobs[vi];
        let band = if g > 0 { floor_div_i64(lb[m + vi], (6 * g).max(1)) } else { 0 };
        (topo_depth[m + vi], band, j.rank_in_gap % 2, j.rank_in_gap, j.lane, j.ordinal)
    });

    let vv_sq = i128::from(req.frame.via_center_gap_nm) * i128::from(req.frame.via_center_gap_nm);
    let mut placed_barrels: Vec<PointNm> = Vec::new();
    let mut anchors: Vec<Option<ViaAnchor>> = vec![None; via_jobs.len()];

    for vi in via_order {
        tighten(&mut lb, &mut ub)?;
        let job = &via_jobs[vi];
        let nl = &lanes[job.lane];
        let u_lo = lb[m + vi];
        let u_hi = ub[m + vi];
        let mut chosen: Option<(i64, PointNm, Vec<PointNm>, i64)> = None;

        let mut try_cand = |cand_u: i64| -> Result<bool, BusPlanError> {
            stats.via_candidates += 1;
            let (center, barrels, du) = via_barrel_points(
                &req.frame,
                cand_u,
                job.offset_nm,
                nl.base.is_diff_pair,
                job.is_pol_swap,
            )?;
            if !via_position_clear_of_keepouts(&barrels, req) {
                return Ok(false);
            }
            for &bp in &barrels {
                for &ep in &placed_barrels {
                    let dx = i128::from(bp.x_nm) - i128::from(ep.x_nm);
                    let dy = i128::from(bp.y_nm) - i128::from(ep.y_nm);
                    if dx * dx + dy * dy < vv_sq {
                        return Ok(false);
                    }
                }
            }
            chosen = Some((cand_u, center, barrels, du));
            Ok(true)
        };

        let mut u = ceil_grid(u_lo, g);
        if u > u_hi {
            if !try_cand(u_lo)? && u_hi != u_lo {
                let _ = try_cand(u_hi)?;
            }
        } else {
            while u <= u_hi {
                if try_cand(u)? {
                    break;
                }
                u += g;
            }
        }

        let Some((u_pick, center, barrels, du)) = chosen else {
            return Err(BusPlanError::NoViaRoom {
                lane: job.lane,
                ordinal: job.ordinal,
            });
        };
        lb[m + vi] = u_pick;
        ub[m + vi] = u_pick;
        placed_barrels.extend(barrels);
        anchors[vi] = Some(ViaAnchor {
            lane_index: job.lane,
            ordinal: job.ordinal,
            u_nm: u_pick,
            x_nm: center.x_nm,
            y_nm: center.y_nm,
            from_layer: req.available_layers[job.from_lidx],
            to_layer: req.available_layers[job.to_lidx],
            radius_nm: req.frame.via_diameter_nm / 2,
            pair_barrel_offset_nm: du,
            hard: true,
        });
    }

    // Lock crossings sequentially in topological order
    tighten(&mut lb, &mut ub)?;
    let mut cross_u = vec![0i64; m];
    for &u_node in &topo {
        if u_node < m {
            let snapped = ceil_grid(lb[u_node], g);
            let pick = if snapped <= ub[u_node] { snapped } else { lb[u_node] };
            lb[u_node] = pick;
            ub[u_node] = pick;
            cross_u[u_node] = pick;
            for &(v, sep) in &edges_fwd[u_node] {
                lb[v] = lb[v].max(pick.saturating_add(sep));
            }
        }
    }

    // Assemble final crossings, vias, runs, and objective
    let vias: Vec<ViaAnchor> = anchors.into_iter().map(|a| a.unwrap()).collect();
    let mut lane_ev_pos = vec![0usize; k];
    let mut crossings = Vec::with_capacity(m);
    for t in 0..m {
        let pair = word[t];
        let pi = lane_ev_pos[pair.i];
        let pj = lane_ev_pos[pair.j];
        lane_ev_pos[pair.i] += 1;
        lane_ev_pos[pair.j] += 1;
        let li = req.available_layers[event_colors[pair.i][pi]];
        let lj = req.available_layers[event_colors[pair.j][pj]];
        let static_lane = if lane_via_nodes[pair.i].is_empty() { pair.i } else { pair.j };
        let moving_lane = if static_lane == pair.i { pair.j } else { pair.i };
        crossings.push(PlannedCrossing {
            pair,
            u_nm: cross_u[t],
            static_lane,
            moving_lane,
            layer_i: li,
            layer_j: lj,
        });
    }

    let mut planned_lanes = Vec::with_capacity(k);
    let mut planar_backbone = Vec::new();
    let mut total_changes = 0usize;
    let mut total_barrels = 0usize;
    let mut over_two = 0usize;

    for l in 0..k {
        let nl = &lanes[l];
        let v_idxs: Vec<usize> = lane_via_nodes[l].iter().map(|&nid| nid - m).collect();
        let n_changes = v_idxs.len();
        let is_backbone = n_changes == 0;
        if is_backbone {
            planar_backbone.push(l);
        }
        total_changes += n_changes;
        total_barrels += n_changes * if nl.base.is_diff_pair { 2 } else { 1 };
        if n_changes > 2 {
            over_two += n_changes - 2;
        }

        // Build LayerRuns with exact precomputed board corridor_bounds (E3)
        let mut runs = Vec::new();
        let mut cur_u = req.frame.u_min_nm;
        let mut cur_layer = nl.base.start_layer;
        let half_corr = req.frame.lane_width_nm / 2
            + req.frame.clearance_nm
            + if nl.base.is_diff_pair { req.frame.pair_pitch_nm / 2 } else { 0 };
        let mut gap_cursor = 0usize;
        let mut emit_run = |u_lo: i64, u_hi: i64, layer: i32, off_min: i64, off_max: i64, off_rep: i64| -> Result<(), BusPlanError> {
            let c0 = req.frame.axis.project_point(req.frame.origin, u_lo, off_min - half_corr)?;
            let c1 = req.frame.axis.project_point(req.frame.origin, u_lo, off_max + half_corr)?;
            let c2 = req.frame.axis.project_point(req.frame.origin, u_hi, off_min - half_corr)?;
            let c3 = req.frame.axis.project_point(req.frame.origin, u_hi, off_max + half_corr)?;
            let bounds = BoundsNm {
                min_x_nm: c0.x_nm.min(c1.x_nm).min(c2.x_nm).min(c3.x_nm),
                min_y_nm: c0.y_nm.min(c1.y_nm).min(c2.y_nm).min(c3.y_nm),
                max_x_nm: c0.x_nm.max(c1.x_nm).max(c2.x_nm).max(c3.x_nm),
                max_y_nm: c0.y_nm.max(c1.y_nm).max(c2.y_nm).max(c3.y_nm),
            };
            runs.push(LayerRun {
                u_lo_nm: u_lo,
                u_hi_nm: u_hi,
                offset_nm: off_rep,
                layer,
                corridor_bounds: bounds,
            });
            Ok(())
        };

        let mut run_off_min = gap_offsets[l][0];
        let mut run_off_max = gap_offsets[l][0];
        let mut run_off_rep = gap_offsets[l][0];
        for &(nid, is_via) in &lane_timeline[l] {
            if is_via {
                let va = &vias[nid - m];
                emit_run(cur_u, va.u_nm, cur_layer, run_off_min, run_off_max, run_off_rep)?;
                cur_u = va.u_nm;
                cur_layer = va.to_layer;
                let off_now = gap_offsets[l][gap_cursor.min(gap_offsets[l].len() - 1)];
                run_off_min = off_now;
                run_off_max = off_now;
                run_off_rep = off_now;
            } else {
                gap_cursor += 1;
                let off_next = gap_offsets[l][gap_cursor.min(gap_offsets[l].len() - 1)];
                run_off_min = run_off_min.min(off_next);
                run_off_max = run_off_max.max(off_next);
            }
        }
        emit_run(cur_u, req.frame.u_max_nm, cur_layer, run_off_min, run_off_max, run_off_rep)?;

        planned_lanes.push(PlannedLane {
            lane_index: l,
            lane_id: nl.base.id.clone(),
            net: nl.base.net.clone(),
            backbone: is_backbone,
            allowed_layer_mask: nl.allowed_mask,
            runs,
            via_indices: v_idxs,
        });
    }

    Ok(BusLayerPlan {
        frame: req.frame,
        permutation: lanes.iter().map(|nl| nl.base.end_rank).collect(),
        planar_backbone,
        crossings,
        lanes: planned_lanes,
        vias,
        objective: PlanObjective {
            layer_changes: total_changes,
            physical_barrels: total_barrels,
            over_two_via_charge: over_two,
            soft_cut_charge: 0,
            lower_bound_vias,
        },
        stats: *stats,
        optimality_proved: false,
    })
}

#[inline]
fn plan_score_key(obj: &PlanObjective) -> (usize, usize, usize) {
    let weighted = obj.physical_barrels + 5 * obj.over_two_via_charge + obj.soft_cut_charge;
    (weighted, obj.physical_barrels, obj.layer_changes)
}

/// Weighted LIS on a subset of lanes eligible for 0-change planar backbone on a given layer.
fn max_weight_increasing_subseq(items: &[(usize, usize)]) -> usize {
    // items: (end_rank, weight) in increasing start_rank order
    let n = items.len();
    if n == 0 {
        return 0;
    }
    let mut dp = vec![0usize; n];
    let mut best = 0usize;
    for i in 0..n {
        let mut cur = items[i].1;
        for j in 0..i {
            if items[j].0 < items[i].0 {
                cur = cur.max(dp[j] + items[i].1);
            }
        }
        dp[i] = cur;
        best = best.max(cur);
    }
    best
}

/// Compute mathematically sound lower bounds `(lb_logical_changes, lb_physical_barrels)` valid for any layer count.
fn compute_exact_lower_bounds(lanes: &[NormalizedLane], num_layers: usize) -> (usize, usize) {
    let mut base_changes = 0usize;
    let mut base_barrels = 0usize;
    let mut eligible_by_layer: Vec<Vec<(usize, usize)>> = vec![Vec::new(); num_layers];
    let mut eligible_barrels_by_layer: Vec<Vec<(usize, usize)>> = vec![Vec::new(); num_layers];

    for nl in lanes {
        let bmult = if nl.base.is_diff_pair { 2 } else { 1 };
        if nl.start_lidx != nl.end_lidx {
            base_changes += 1;
            base_barrels += bmult;
        } else if nl.needs_pol_swap {
            base_changes += 2;
            base_barrels += 2 * bmult;
        } else {
            // Either stays on start_lidx (0 changes) or dives and returns (>= 2 changes)
            eligible_by_layer[nl.start_lidx].push((nl.base.end_rank, 2));
            eligible_barrels_by_layer[nl.start_lidx].push((nl.base.end_rank, 2 * bmult));
        }
    }

    for lidx in 0..num_layers {
        let tot_c: usize = eligible_by_layer[lidx].iter().map(|x| x.1).sum();
        let saved_c = max_weight_increasing_subseq(&eligible_by_layer[lidx]);
        base_changes += tot_c - saved_c;

        let tot_b: usize = eligible_barrels_by_layer[lidx].iter().map(|x| x.1).sum();
        let saved_b = max_weight_increasing_subseq(&eligible_barrels_by_layer[lidx]);
        base_barrels += tot_b - saved_b;
    }
    (base_changes, base_barrels)
}

/// Stage C/D unified exact branch-and-bound layer assignment for a fixed reduced word.
/// Uses rigid-block contraction (via_keepout & narrow-window hard propagation),
/// XOR 2-coloring / greedy clique lower-bound pruning, unit propagation, and Stage E verification.
#[allow(clippy::too_many_arguments)]
fn solve_layers_for_reduced_word(
    word: &[InversionPair],
    win_bounds: &[(i64, i64)],
    lanes: &[NormalizedLane],
    req: &BusPlanRequest,
    lower_bound_vias: usize,
    lower_bound_barrels: usize,
    best_plan: &mut Option<BusLayerPlan>,
    last_via_err: &mut Option<BusPlanError>,
    stats: &mut SearchStats,
    layer_budget_hit: &mut bool,
) {
    let k = lanes.len();
    let m = word.len();
    let num_layers = req.available_layers.len();
    let max_chg = req.transition.max_changes_per_lane;
    let h_base = req.frame.same_lane_via_gap_nm / 2;
    let u_via_min = req.frame.u_min_nm + req.frame.source_escape_band_nm;
    let u_via_max = req.frame.u_max_nm - req.frame.destination_end_margin_nm;

    // 1. Track per-lane crossing sequences and exact lateral ranks/offsets in every gap
    let mut cur_order: Vec<usize> = (0..k).collect();
    let mut lane_events: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut gap_ranks: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut gap_offsets: Vec<Vec<i64>> = vec![Vec::new(); k];

    let init_offs = slot_offsets_for_order(&cur_order, lanes, &req.frame);
    for (rank, &l) in cur_order.iter().enumerate() {
        gap_ranks[l].push(rank);
        gap_offsets[l].push(init_offs[l]);
    }
    for (t, &pair) in word.iter().enumerate() {
        lane_events[pair.i].push(t);
        lane_events[pair.j].push(t);
        let pos = cur_order
            .windows(2)
            .position(|w| (w[0] == pair.i && w[1] == pair.j) || (w[0] == pair.j && w[1] == pair.i));
        if let Some(p) = pos {
            cur_order.swap(p, p + 1);
        }
        let offs = slot_offsets_for_order(&cur_order, lanes, &req.frame);
        for &l in &[pair.i, pair.j] {
            let r = cur_order.iter().position(|&x| x == l).unwrap_or(0);
            gap_ranks[l].push(r);
            gap_offsets[l].push(offs[l]);
        }
    }

    // Handle 0-crossing buses directly via Stage E
    if m == 0 {
        let empty_cols = vec![Vec::new(); k];
        match schedule_crossings_and_vias(
            word,
            win_bounds,
            &gap_ranks,
            &gap_offsets,
            &lane_events,
            &empty_cols,
            lanes,
            req,
            lower_bound_vias,
            stats,
        ) {
            Ok(plan) => {
                let take = best_plan
                    .as_ref()
                    .map_or(true, |b| plan_score_key(&plan.objective) < plan_score_key(&b.objective));
                if take {
                    *best_plan = Some(plan);
                }
            }
            Err(e @ BusPlanError::NoViaRoom { .. }) => *last_via_err = Some(e),
            Err(_) => {}
        }
        return;
    }

    // 2. Contract rigid blocks: consecutive crossings on the same lane with NO legal via slot
    // between them MUST share the exact same copper layer (zero-branch hard propagation).
    let mut lane_blocks: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut event_to_block: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut block_lane: Vec<usize> = Vec::new();
    let mut block_init_domain: Vec<u64> = Vec::new();

    for l in 0..k {
        let evs = &lane_events[l];
        if evs.is_empty() {
            continue;
        }
        let nl = &lanes[l];
        let mut cur_blk = block_lane.len();
        block_lane.push(l);
        block_init_domain.push(nl.allowed_mask);
        lane_blocks[l].push(cur_blk);
        event_to_block[l].push(cur_blk);

        // Pin first block if no legal via before first crossing
        let first_cross = word[evs[0]];
        let extra0 = if lanes[first_cross.i].base.is_diff_pair || lanes[first_cross.j].base.is_diff_pair {
            req.frame.pair_pitch_nm
        } else {
            0
        };
        let pre_hi = win_bounds[evs[0]].1.saturating_sub(h_base + extra0).min(u_via_max);
        if pre_hi < u_via_min {
            if last_via_err.is_none() {
                *last_via_err = Some(BusPlanError::NoViaRoom { lane: l, ordinal: 0 });
            }
            block_init_domain[cur_blk] &= 1u64 << nl.start_lidx;
        } else if !interval_has_legal_via_u(u_via_min, pre_hi, gap_offsets[l][0], nl.base.is_diff_pair, req) {
            block_init_domain[cur_blk] &= 1u64 << nl.start_lidx;
        }

        for ei in 1..evs.len() {
            let prev_t = evs[ei - 1];
            let next_t = evs[ei];
            let p_prev = word[prev_t];
            let p_next = word[next_t];
            let e_prev = if lanes[p_prev.i].base.is_diff_pair || lanes[p_prev.j].base.is_diff_pair {
                req.frame.pair_pitch_nm
            } else {
                0
            };
            let e_next = if lanes[p_next.i].base.is_diff_pair || lanes[p_next.j].base.is_diff_pair {
                req.frame.pair_pitch_nm
            } else {
                0
            };
            let gap_lo = win_bounds[prev_t].0.saturating_add(h_base + e_prev).max(u_via_min);
            let gap_hi = win_bounds[next_t].1.saturating_sub(h_base + e_next).min(u_via_max);
            let can_switch = interval_has_legal_via_u(
                gap_lo,
                gap_hi,
                gap_offsets[l][ei],
                nl.base.is_diff_pair,
                req,
            );
            if can_switch {
                cur_blk = block_lane.len();
                block_lane.push(l);
                block_init_domain.push(nl.allowed_mask);
                lane_blocks[l].push(cur_blk);
            }
            event_to_block[l].push(cur_blk);
        }

        // Pin last block if no legal via after last crossing
        let last_t = *evs.last().unwrap();
        let last_cross = word[last_t];
        let extra_last = if lanes[last_cross.i].base.is_diff_pair || lanes[last_cross.j].base.is_diff_pair {
            req.frame.pair_pitch_nm
        } else {
            0
        };
        let post_lo = win_bounds[last_t].0.saturating_add(h_base + extra_last).max(u_via_min);
        if post_lo > u_via_max {
            if last_via_err.is_none() {
                *last_via_err = Some(BusPlanError::NoViaRoom { lane: l, ordinal: 1 });
            }
            block_init_domain[cur_blk] &= 1u64 << nl.end_lidx;
        } else if !interval_has_legal_via_u(post_lo, u_via_max, gap_offsets[l][evs.len()], nl.base.is_diff_pair, req) {
            block_init_domain[cur_blk] &= 1u64 << nl.end_lidx;
        }
    }

    let nb = block_lane.len();
    if block_init_domain.iter().any(|&d| d == 0) {
        return;
    }

    // 3. Build crossing inequality graph on rigid blocks
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); nb];
    let mut ev_cursor = vec![0usize; k];
    for &pair in word {
        let bi = event_to_block[pair.i][ev_cursor[pair.i]];
        let bj = event_to_block[pair.j][ev_cursor[pair.j]];
        ev_cursor[pair.i] += 1;
        ev_cursor[pair.j] += 1;
        if bi == bj {
            return;
        }
        if !adj[bi].contains(&bj) {
            adj[bi].push(bj);
            adj[bj].push(bi);
        }
    }

    // 4. Instant structural infeasibility checks (2L bipartiteness / multi-layer clique bound)
    if num_layers == 2 {
        let mut parity: Vec<i8> = vec![-1; nb];
        let mut q = std::collections::VecDeque::new();
        for start in 0..nb {
            if parity[start] != -1 {
                continue;
            }
            parity[start] = 0;
            q.push_back(start);
            while let Some(u) = q.pop_front() {
                for &v in &adj[u] {
                    if parity[v] == -1 {
                        parity[v] = 1 - parity[u];
                        q.push_back(v);
                    } else if parity[v] == parity[u] {
                        return; // Odd frustration cycle on 2 layers -> provably infeasible!
                    }
                }
            }
        }
    } else {
        // Greedy clique check from every vertex (catches K_4 on 3L immediately)
        for start in 0..nb {
            let mut clique = vec![start];
            let mut cands = adj[start].clone();
            cands.sort_by(|&a, &b| adj[b].len().cmp(&adj[a].len()).then_with(|| a.cmp(&b)));
            for v in cands {
                if clique.iter().all(|&u| adj[u].contains(&v)) {
                    clique.push(v);
                    if clique.len() > num_layers {
                        return; // Clique size exceeds available layers -> provably infeasible!
                    }
                }
            }
        }
    }

    // 5. Branch-and-bound with MRV + unit propagation + per-lane parity/budget/objective pruning
    struct BbCtx<'a> {
        word: &'a [InversionPair],
        win_bounds: &'a [(i64, i64)],
        gap_ranks: &'a [Vec<usize>],
        gap_offsets: &'a [Vec<i64>],
        lane_events: &'a [Vec<usize>],
        lane_blocks: &'a [Vec<usize>],
        event_to_block: &'a [Vec<usize>],
        block_lane: &'a [usize],
        adj: &'a [Vec<usize>],
        lanes: &'a [NormalizedLane],
        req: &'a BusPlanRequest,
        max_chg: usize,
        lower_bound_vias: usize,
        lower_bound_barrels: usize,
        best_plan: &'a mut Option<BusLayerPlan>,
        last_via_err: &'a mut Option<BusPlanError>,
        stats: &'a mut SearchStats,
        budget_hit: &'a mut bool,
    }

    fn lower_bound_check(ctx: &BbCtx<'_>, assigned: &[Option<usize>]) -> Option<(usize, usize, usize)> {
        let mut lb_changes = 0usize;
        let mut lb_barrels = 0usize;
        let mut lb_over2 = 0usize;
        let mut free_zero_by_layer: Vec<Vec<(usize, usize)>> = vec![Vec::new(); ctx.req.available_layers.len()];

        for (l, nl) in ctx.lanes.iter().enumerate() {
            let bmult = if nl.base.is_diff_pair { 2 } else { 1 };
            let blks = &ctx.lane_blocks[l];
            if blks.is_empty() {
                let c = if nl.start_lidx != nl.end_lidx {
                    1
                } else if nl.needs_pol_swap {
                    2
                } else {
                    0
                };
                if c > ctx.max_chg {
                    return None;
                }
                lb_changes += c;
                lb_barrels += c * bmult;
                if c > 2 {
                    lb_over2 += c - 2;
                }
                continue;
            }
            let mut min_c = 0usize;
            let mut prev_known = nl.start_lidx;
            let mut all_assigned = true;
            for &b in blks {
                if let Some(c) = assigned[b] {
                    if c != prev_known {
                        min_c += 1;
                    }
                    prev_known = c;
                } else {
                    all_assigned = false;
                }
            }
            if prev_known != nl.end_lidx {
                min_c += 1;
            }
            if nl.needs_pol_swap {
                let pol_floor = if nl.start_lidx == nl.end_lidx { 2 } else { 1 };
                min_c = min_c.max(pol_floor);
            }
            if min_c > ctx.max_chg {
                return None;
            }
            if min_c == 0 && !all_assigned && nl.start_lidx == nl.end_lidx && !nl.needs_pol_swap {
                free_zero_by_layer[nl.start_lidx].push((nl.base.end_rank, 2 * bmult));
            }
            lb_changes += min_c;
            lb_barrels += min_c * bmult;
            if min_c > 2 {
                lb_over2 += min_c - 2;
            }
        }

        // Lemma 1 clique/LIS tail bound for unassigned zero-change lanes on the same layer
        for items in &free_zero_by_layer {
            if items.len() > 1 {
                let tot: usize = items.iter().map(|x| x.1).sum();
                let saved = max_weight_increasing_subseq(items);
                lb_barrels += tot - saved;
            }
        }
        let lb_weighted = lb_barrels + 5 * lb_over2;
        Some((lb_weighted, lb_barrels, lb_changes))
    }

    fn propagate(
        ctx: &BbCtx<'_>,
        domains: &mut [u64],
        assigned: &mut [Option<usize>],
        mut queue: Vec<(usize, usize)>,
    ) -> bool {
        while let Some((u, c)) = queue.pop() {
            if let Some(prev) = assigned[u] {
                if prev != c {
                    return false;
                }
                continue;
            }
            if (domains[u] & (1u64 << c)) == 0 {
                return false;
            }
            assigned[u] = Some(c);
            domains[u] = 1u64 << c;
            for &v in &ctx.adj[u] {
                let new_dom = domains[v] & !(1u64 << c);
                if new_dom == 0 {
                    return false;
                }
                if new_dom != domains[v] {
                    domains[v] = new_dom;
                    if assigned[v].is_none() && new_dom.count_ones() == 1 {
                        let forced = new_dom.trailing_zeros() as usize;
                        queue.push((v, forced));
                    }
                }
            }
        }
        true
    }

    fn dfs(ctx: &mut BbCtx<'_>, domains: &[u64], assigned: &[Option<usize>]) {
        if *ctx.budget_hit {
            return;
        }
        // Early stop if incumbent already hits mathematical lower bound
        if let Some(ref bp) = ctx.best_plan {
            if bp.objective.physical_barrels <= ctx.lower_bound_barrels
                && bp.objective.layer_changes <= ctx.lower_bound_vias
                && bp.objective.over_two_via_charge == 0
            {
                return;
            }
        }
        ctx.stats.layer_states += 1;
        if ctx.stats.layer_states > ctx.req.max_layer_states {
            *ctx.budget_hit = true;
            return;
        }

        let Some((lb_w, lb_b, lb_c)) = lower_bound_check(ctx, assigned) else {
            ctx.stats.backtracks += 1;
            return;
        };
        if let Some(ref bp) = ctx.best_plan {
            if (lb_w, lb_b, lb_c) >= plan_score_key(&bp.objective) {
                ctx.stats.backtracks += 1;
                return;
            }
        }

        // MRV / DSATUR variable selection: smallest domain, tie-break highest conflict degree
        let mut pick: Option<usize> = None;
        let mut pick_key = (u32::MAX, 0usize, usize::MAX);
        for b in 0..domains.len() {
            if assigned[b].is_some() {
                continue;
            }
            let dsize = domains[b].count_ones();
            let deg = ctx.adj[b].len();
            let key = (dsize, usize::MAX - deg, b);
            if key < pick_key {
                pick_key = key;
                pick = Some(b);
            }
        }

        let Some(u) = pick else {
            // Complete valid coloring! Run Stage E to check via geometry & spacing
            let k = ctx.lanes.len();
            let mut ev_cols = vec![Vec::new(); k];
            for l in 0..k {
                ev_cols[l] = ctx.event_to_block[l]
                    .iter()
                    .map(|&b| assigned[b].unwrap())
                    .collect();
            }
            match schedule_crossings_and_vias(
                ctx.word,
                ctx.win_bounds,
                ctx.gap_ranks,
                ctx.gap_offsets,
                ctx.lane_events,
                &ev_cols,
                ctx.lanes,
                ctx.req,
                ctx.lower_bound_vias,
                ctx.stats,
            ) {
                Ok(plan) => {
                    let take = ctx.best_plan.as_ref().map_or(true, |b| {
                        plan_score_key(&plan.objective) < plan_score_key(&b.objective)
                    });
                    if take {
                        *ctx.best_plan = Some(plan);
                    }
                }
                Err(e @ BusPlanError::NoViaRoom { .. }) => *ctx.last_via_err = Some(e),
                Err(_) => {}
            }
            return;
        };

        // Order candidate colors for block `u`: prefer staying on lane's start_lidx (or previous block's layer) first!
        let l = ctx.block_lane[u];
        let pref_layer = ctx.lanes[l].start_lidx;
        let mut dom = domains[u];
        let mut cands = Vec::with_capacity(dom.count_ones() as usize);
        while dom != 0 {
            let c = dom.trailing_zeros() as usize;
            cands.push(c);
            dom &= dom - 1;
        }
        cands.sort_by_key(|&c| {
            let same_start = usize::from(c != pref_layer);
            let same_end = usize::from(c != ctx.lanes[l].end_lidx);
            (same_start, same_end, c)
        });

        for c in cands {
            let mut next_dom = domains.to_vec();
            let mut next_asg = assigned.to_vec();
            if propagate(ctx, &mut next_dom, &mut next_asg, vec![(u, c)]) {
                dfs(ctx, &next_dom, &next_asg);
            } else {
                ctx.stats.backtracks += 1;
            }
            if *ctx.budget_hit {
                return;
            }
        }
    }

    // Seed unit propagation with any already-singleton pinned domains
    let mut init_dom = block_init_domain;
    let mut init_asg = vec![None; nb];
    let init_q: Vec<(usize, usize)> = (0..nb)
        .filter(|&b| init_dom[b].count_ones() == 1)
        .map(|b| (b, init_dom[b].trailing_zeros() as usize))
        .collect();

    let mut ctx = BbCtx {
        word,
        win_bounds,
        gap_ranks: &gap_ranks,
        gap_offsets: &gap_offsets,
        lane_events: &lane_events,
        lane_blocks: &lane_blocks,
        event_to_block: &event_to_block,
        block_lane: &block_lane,
        adj: &adj,
        lanes,
        req,
        max_chg,
        lower_bound_vias,
        lower_bound_barrels,
        best_plan,
        last_via_err,
        stats,
        budget_hit: layer_budget_hit,
    };

    if propagate(&ctx, &mut init_dom, &mut init_asg, init_q) {
        dfs(&mut ctx, &init_dom, &init_asg);
    }
}

/// Pure-safe-Rust BGA-to-BGA multi-layer crossing-order, layer-assignment, and via-anchor planner.
pub fn plan_bus_layers_and_vias(req: &BusPlanRequest) -> Result<BusLayerPlan, BusPlanError> {
    if req.lanes.is_empty() {
        return Err(BusPlanError::EmptyBus);
    }
    let k = req.lanes.len();
    if k > MAX_BUS_PLAN_LANES {
        return Err(BusPlanError::TooManyLanes {
            count: k,
            max: MAX_BUS_PLAN_LANES,
        });
    }
    if req.available_layers.is_empty() || req.available_layers.len() > 64 {
        return Err(BusPlanError::InvalidFrame(
            "available_layers must have 1..=64 unique copper layers".into(),
        ));
    }
    let mut layer_to_idx: BTreeMap<i32, usize> = BTreeMap::new();
    for (idx, &lid) in req.available_layers.iter().enumerate() {
        if layer_to_idx.insert(lid, idx).is_some() {
            return Err(BusPlanError::InvalidFrame(format!("duplicate layer ID {lid}")));
        }
    }

    // Validate frame geometry & Haas parameters
    let f = &req.frame;
    f.axis.validate()?;
    if f.u_max_nm <= f.u_min_nm
        || f.grid_nm <= 0
        || f.router_grid_nm <= 0
        || f.lane_pitch_nm <= 0
        || f.lane_width_nm <= 0
        || f.clearance_nm < 0
        || f.pair_pitch_nm <= 0
        || f.via_diameter_nm <= 0
        || f.via_hole_nm < 0
        || f.via_hole_nm > f.via_diameter_nm
        || f.via_center_gap_nm <= 0
        || f.same_lane_via_gap_nm <= 0
        || f.source_escape_band_nm < 0
        || f.destination_end_margin_nm < 0
    {
        return Err(BusPlanError::InvalidFrame("non-positive frame or via geometry".into()));
    }

    // Stage A: validate permutation & build normalized lanes ordered by start_rank
    let base_lanes: Vec<BusLane> = req.lanes.iter().map(|l| l.base.clone()).collect();
    let diag = diagnose_bus_window(&base_lanes, &req.available_layers).map_err(|e| match e {
        BusReject::EmptyBus => BusPlanError::EmptyBus,
        BusReject::DuplicateLaneId(s) => BusPlanError::InvalidPermutation(format!("duplicate lane {s}")),
        BusReject::InvalidPermutation(s) => BusPlanError::InvalidPermutation(s),
        BusReject::InsufficientLayers => BusPlanError::NoLayerAssignment,
    })?;

    let all_layers_mask: u64 = if req.available_layers.len() == 64 {
        u64::MAX
    } else {
        (1u64 << req.available_layers.len()) - 1
    };
    let global_mask = if req.transition.global_allowed_layer_mask == 0 {
        all_layers_mask
    } else {
        req.transition.global_allowed_layer_mask & all_layers_mask
    };

    let mut by_start: Vec<Option<NormalizedLane>> = vec![None; k];
    for pl in &req.lanes {
        let s_idx = *layer_to_idx
            .get(&pl.base.start_layer)
            .ok_or(BusPlanError::UnsupportedLayer(pl.base.start_layer))?;
        let e_idx = *layer_to_idx
            .get(&pl.base.end_layer)
            .ok_or(BusPlanError::UnsupportedLayer(pl.base.end_layer))?;
        let eff_mask = if pl.allowed_layer_mask == 0 {
            global_mask
        } else {
            pl.allowed_layer_mask & all_layers_mask
        };
        if (eff_mask & (1u64 << s_idx)) == 0 || (eff_mask & (1u64 << e_idx)) == 0 {
            return Err(BusPlanError::NoLayerAssignment);
        }
        let needs_pol_swap = pl.base.is_diff_pair && pl.base.start_polarity_cw != pl.base.end_polarity_cw;
        by_start[pl.base.start_rank] = Some(NormalizedLane {
            base: pl.base.clone(),
            start_lidx: s_idx,
            end_lidx: e_idx,
            allowed_mask: eff_mask,
            needs_pol_swap,
        });
    }
    let norm_lanes: Vec<NormalizedLane> = by_start.into_iter().map(|o| o.unwrap()).collect();

    // Early physical via-room check for lanes that strictly require >= 1 or >= 2 vias
    let trunk_via_span = (f.u_max_nm - f.destination_end_margin_nm)
        - (f.u_min_nm + f.source_escape_band_nm);
    for (l, nl) in norm_lanes.iter().enumerate() {
        let min_vias = if nl.start_lidx != nl.end_lidx {
            1
        } else if nl.needs_pol_swap {
            2
        } else {
            0
        };
        if min_vias >= 1 && trunk_via_span < 0 {
            return Err(BusPlanError::NoViaRoom { lane: l, ordinal: 0 });
        }
        if min_vias >= 2 {
            let need_span = f.same_lane_via_gap_nm
                + if nl.base.is_diff_pair { f.pair_pitch_nm } else { 0 };
            if trunk_via_span < need_span {
                return Err(BusPlanError::NoViaRoom { lane: l, ordinal: 1 });
            }
        }
    }

    // Build crossing windows map for every inversion pair
    let inv_set: BTreeSet<InversionPair> = diag.inversions.iter().copied().collect();
    let default_win_lo = f.u_min_nm + f.source_escape_band_nm;
    let default_win_hi = f.u_max_nm - f.destination_end_margin_nm;
    let mut win_map: BTreeMap<InversionPair, (i64, i64)> = BTreeMap::new();
    for &p in &diag.inversions {
        win_map.insert(p, (default_win_lo, default_win_hi));
    }
    for &w in &req.crossing_windows {
        if w.i >= w.j || w.j >= k || w.u_lo_nm > w.u_hi_nm {
            return Err(BusPlanError::InvalidFrame(format!(
                "invalid crossing window ({}, {}) [{}, {}]",
                w.i, w.j, w.u_lo_nm, w.u_hi_nm
            )));
        }
        let pair = InversionPair { i: w.i, j: w.j };
        if !inv_set.contains(&pair) {
            return Err(BusPlanError::InvalidFrame(format!(
                "crossing window ({}, {}) is not an inversion pair",
                w.i, w.j
            )));
        }
        let lo = w.u_lo_nm.max(f.u_min_nm);
        let hi = w.u_hi_nm.min(f.u_max_nm);
        if lo > hi {
            return Err(BusPlanError::NoCrossingOrder);
        }
        win_map.insert(pair, (lo, hi));
    }
    for &(lo, hi) in win_map.values() {
        if lo > hi {
            return Err(BusPlanError::NoCrossingOrder);
        }
    }

    let (lb_vias, lb_barrels) = compute_exact_lower_bounds(&norm_lanes, req.available_layers.len());
    let mut stats = SearchStats {
        crossing_states: 0,
        layer_states: 0,
        via_candidates: 0,
        backtracks: 0,
    };

    let mut best_plan: Option<BusLayerPlan> = None;
    let mut last_via_err: Option<BusPlanError> = None;
    let mut crossing_budget_hit = false;
    let mut layer_budget_hit = false;
    let mut valid_orders_found = 0usize;

    // Stage B: DFS reduced-word enumeration with Papi adjacency + window lookahead pruning
    let max_c_states = req.max_crossing_states.max(1);
    let m_total = diag.inversions.len();
    let sep_cross = 2 * f.grid_nm;
    let perm = &diag.permutation;

    struct WordSearch<'a> {
        perm: &'a [usize],
        win_map: &'a BTreeMap<InversionPair, (i64, i64)>,
        norm_lanes: &'a [NormalizedLane],
        req: &'a BusPlanRequest,
        m_total: usize,
        sep_cross: i64,
        max_c_states: usize,
        lb_vias: usize,
        lb_barrels: usize,
        best_plan: &'a mut Option<BusLayerPlan>,
        last_via_err: &'a mut Option<BusPlanError>,
        stats: &'a mut SearchStats,
        crossing_budget_hit: &'a mut bool,
        layer_budget_hit: &'a mut bool,
        valid_orders_found: &'a mut usize,
    }

    fn dfs_words(
        ws: &mut WordSearch<'_>,
        order: &mut [usize],
        lane_min_u: &[i64],
        word: &mut Vec<InversionPair>,
        word_wins: &mut Vec<(i64, i64)>,
    ) {
        if *ws.crossing_budget_hit {
            return;
        }
        // Early stop if mathematical lower bound already proved
        if let Some(ref bp) = ws.best_plan {
            if bp.objective.physical_barrels <= ws.lb_barrels
                && bp.objective.layer_changes <= ws.lb_vias
                && bp.objective.over_two_via_charge == 0
            {
                return;
            }
        }
        ws.stats.crossing_states += 1;
        if ws.stats.crossing_states > ws.max_c_states {
            *ws.crossing_budget_hit = true;
            return;
        }

        if word.len() == ws.m_total {
            *ws.valid_orders_found += 1;
            solve_layers_for_reduced_word(
                word,
                word_wins,
                ws.norm_lanes,
                ws.req,
                ws.lb_vias,
                ws.lb_barrels,
                ws.best_plan,
                ws.last_via_err,
                ws.stats,
                ws.layer_budget_hit,
            );
            return;
        }

        // Collect all currently adjacent inverted pairs (guaranteed valid Papi reduced-word transitions)
        let mut cands: Vec<(i64, i64, usize, InversionPair)> = Vec::new();
        for pos in 0..(order.len() - 1) {
            let a = order[pos];
            let b = order[pos + 1];
            if a < b && ws.perm[a] > ws.perm[b] {
                let pair = InversionPair { i: a, j: b };
                let (wlo, whi) = ws.win_map[&pair];
                let earliest = wlo.max(lane_min_u[a]).max(lane_min_u[b]);
                if earliest <= whi {
                    cands.push((whi, earliest, pos, pair));
                }
            }
        }
        cands.sort_by_key(|&(whi, earliest, _, p)| (whi, earliest, p.i, p.j));

        for (_, earliest, pos, pair) in cands {
            let (wlo, whi) = ws.win_map[&pair];
            let next_u = earliest.saturating_add(ws.sep_cross);
            // Lookahead check: ensure no remaining unplaced crossing sharing pair.i or pair.j is already infeasible
            let mut lookahead_ok = true;
            for (&rp, &(_, rhi)) in ws.win_map {
                if rp != pair && (rp.i == pair.i || rp.j == pair.i || rp.i == pair.j || rp.j == pair.j) {
                    // Check if rp hasn't happened yet (i.e., rp.i appears before rp.j in current `order`)
                    let pi = order.iter().position(|&x| x == rp.i).unwrap();
                    let pj = order.iter().position(|&x| x == rp.j).unwrap();
                    if pi < pj && next_u > rhi {
                        lookahead_ok = false;
                        break;
                    }
                }
            }
            if !lookahead_ok {
                ws.stats.backtracks += 1;
                continue;
            }

            let mut next_min_u = lane_min_u.to_vec();
            next_min_u[pair.i] = next_u;
            next_min_u[pair.j] = next_u;
            order.swap(pos, pos + 1);
            word.push(pair);
            word_wins.push((wlo, whi));

            dfs_words(ws, order, &next_min_u, word, word_wins);

            word.pop();
            word_wins.pop();
            order.swap(pos, pos + 1);

            if *ws.crossing_budget_hit {
                return;
            }
        }
    }

    let mut init_order: Vec<usize> = (0..k).collect();
    let init_min_u = vec![f.u_min_nm; k];
    let mut word = Vec::with_capacity(m_total);
    let mut word_wins = Vec::with_capacity(m_total);

    let mut ws = WordSearch {
        perm,
        win_map: &win_map,
        norm_lanes: &norm_lanes,
        req,
        m_total,
        sep_cross,
        max_c_states,
        lb_vias,
        lb_barrels,
        best_plan: &mut best_plan,
        last_via_err: &mut last_via_err,
        stats: &mut stats,
        crossing_budget_hit: &mut crossing_budget_hit,
        layer_budget_hit: &mut layer_budget_hit,
        valid_orders_found: &mut valid_orders_found,
    };
    dfs_words(&mut ws, &mut init_order, &init_min_u, &mut word, &mut word_wins);

    if let Some(mut plan) = best_plan {
        let hit_lb = plan.objective.physical_barrels <= lb_barrels
            && plan.objective.layer_changes <= lb_vias
            && plan.objective.over_two_via_charge == 0;
        plan.optimality_proved = hit_lb || (!crossing_budget_hit && !layer_budget_hit);
        plan.stats = stats;
        return Ok(plan);
    }

    if valid_orders_found == 0 {
        if crossing_budget_hit {
            return Err(BusPlanError::BudgetExceeded {
                phase: "crossing_order",
                states: stats.crossing_states,
            });
        }
        return Err(BusPlanError::NoCrossingOrder);
    }
    if let Some(via_err) = last_via_err {
        return Err(via_err);
    }
    if layer_budget_hit {
        return Err(BusPlanError::BudgetExceeded {
            phase: "layer_assignment",
            states: stats.layer_states,
        });
    }
    if crossing_budget_hit {
        return Err(BusPlanError::BudgetExceeded {
            phase: "crossing_order",
            states: stats.crossing_states,
        });
    }
    if req.available_layers.len() >= 4 {
        Err(BusPlanError::NoFourLayerPlan)
    } else {
        Err(BusPlanError::NoLayerAssignment)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lane(id: &str, s: usize, e: usize) -> BusLane {
        BusLane {
            id: id.into(),
            net: id.into(),
            start_rank: s,
            end_rank: e,
            start_layer: 1,
            end_layer: 1,
            is_diff_pair: false,
            start_polarity_cw: true,
            end_polarity_cw: true,
        }
    }

    #[test]
    fn paper_fig2_four_line_example_3_1_4_2_exact_inversions_precedence_and_via_bound() {
        // 2610.35601v1 Fig. 2 & 3 (1-indexed destination arrival order: 3, 1, 4, 2):
        // Mapping 0-indexed start_rank -> end_rank:
        // lane 0 (1-idx 1) arrives at end_rank 1 (pos 2)
        // lane 1 (1-idx 2) arrives at end_rank 3 (pos 4)
        // lane 2 (1-idx 3) arrives at end_rank 0 (pos 1)
        // lane 3 (1-idx 4) arrives at end_rank 2 (pos 3)
        // Check: arrival sequence at end_rank 0,1,2,3 is lanes (3, 1, 4, 2)!
        // Inversions (i < j, end[i] > end[j]): (0,2)={1,3}, (1,2)={2,3}, (1,3)={2,4}.
        // Mandatory precedence for triple (0,1,2): (0,1) not inv, (0,2) inv, (1,2) inv -> t_{1,2} < t_{0,2} (1-idx: t23 < t13)!
        let lanes = vec![
            lane("L1", 0, 1),
            lane("L2", 1, 3),
            lane("L3", 2, 0),
            lane("L4", 3, 2),
        ];
        let diag = diagnose_bus_window(&lanes, &[1, 2]).unwrap();
        assert_eq!(diag.inversions.len(), 3);
        assert!(diag.inversions.contains(&InversionPair { i: 0, j: 2 }));
        assert!(diag.inversions.contains(&InversionPair { i: 1, j: 2 }));
        assert!(diag.inversions.contains(&InversionPair { i: 1, j: 3 }));
        assert!(
            diag.mandatory_precedences.contains(&CrossingPrecedence {
                earlier: InversionPair { i: 1, j: 2 }, // 1-idx {2,3}
                later: InversionPair { i: 0, j: 2 },   // 1-idx {1,3}
            }),
            "Fig. 2 MUST enforce t23 < t13, got {:?}",
            diag.mandatory_precedences
        );
        assert_eq!(diag.lis_length, 2);
        assert_eq!(diag.two_layer_same_side_via_lower_bound, Some(4));
    }

    #[test]
    fn monotone_and_fully_reversed_buses_match_lemma1_bounds() {
        let mono = vec![lane("A", 0, 0), lane("B", 1, 1), lane("C", 2, 2), lane("D", 3, 3)];
        let d_mono = diagnose_bus_window(&mono, &[1, 2]).unwrap();
        assert_eq!(d_mono.inversions.len(), 0);
        assert_eq!(d_mono.lis_length, 4);
        assert_eq!(d_mono.two_layer_same_side_via_lower_bound, Some(0));

        let rev = vec![lane("A", 0, 3), lane("B", 1, 2), lane("C", 2, 1), lane("D", 3, 0)];
        let d_rev = diagnose_bus_window(&rev, &[1, 2]).unwrap();
        assert_eq!(d_rev.inversions.len(), 6);
        assert_eq!(d_rev.lis_length, 1);
        assert_eq!(d_rev.two_layer_same_side_via_lower_bound, Some(6));
    }

    #[test]
    fn differential_chirality_inversion_flags_polarity_swap_required() {
        let mut l0 = lane("DIFF0", 0, 0);
        l0.is_diff_pair = true;
        l0.start_polarity_cw = true;
        l0.end_polarity_cw = false;
        let l1 = lane("SE1", 1, 1);
        let diag = diagnose_bus_window(&[l0, l1], &[1, 2]).unwrap();
        assert_eq!(diag.polarity_swap_required, vec!["DIFF0".to_string()]);
    }

    #[test]
    fn rejects_invalid_or_duplicate_bus_permutations() {
        let dup = vec![lane("A", 0, 0), lane("A", 1, 1)];
        assert!(matches!(diagnose_bus_window(&dup, &[1, 2]), Err(BusReject::DuplicateLaneId(_))));

        let bad_perm = vec![lane("A", 0, 1), lane("B", 1, 1)];
        assert!(matches!(diagnose_bus_window(&bad_perm, &[1, 2]), Err(BusReject::InvalidPermutation(_))));
    }

    #[test]
    fn full_inversion_triple_emits_middle_betweenness_disjunction() {
        // Wave-4 Stream 5 counterexample: [3, 2, 1] (zero-indexed [2, 1, 0]) has 3 inversions,
        // 0 fixed linear precedences, and 1 mandatory middle-betweenness disjunction:
        // t(0,2) MUST lie strictly between t(0,1) and t(1,2).
        let rev3 = vec![lane("L0", 0, 2), lane("L1", 1, 1), lane("L2", 2, 0)];
        let d = diagnose_bus_window(&rev3, &[1, 2]).unwrap();
        assert_eq!(d.inversions.len(), 3);
        assert!(d.mandatory_precedences.is_empty());
        assert_eq!(
            d.disjunctive_triples,
            vec![MiddleCrossingDisjunction {
                middle: InversionPair { i: 0, j: 2 },
                outer_a: InversionPair { i: 0, j: 1 },
                outer_b: InversionPair { i: 1, j: 2 },
            }]
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn plan_lane(
        id: &str,
        start_rank: usize,
        end_rank: usize,
        start_layer: i32,
        end_layer: i32,
        is_diff_pair: bool,
        start_cw: bool,
        end_cw: bool,
    ) -> BusPlanLane {
        BusPlanLane {
            base: BusLane {
                id: id.into(),
                net: id.into(),
                start_rank,
                end_rank,
                start_layer,
                end_layer,
                is_diff_pair,
                start_polarity_cw: start_cw,
                end_polarity_cw: end_cw,
            },
            allowed_layer_mask: 0,
        }
    }

    fn haas_default_request(
        lanes: Vec<BusPlanLane>,
        available_layers: Vec<i32>,
        u_max_nm: i64,
        via_keepout: Vec<BoundsNm>,
    ) -> BusPlanRequest {
        BusPlanRequest {
            lanes,
            available_layers,
            frame: BusFrameSpec::haas_default(u_max_nm),
            crossing_windows: vec![],
            fixed_keepouts: vec![],
            transition: LayerTransitionRule {
                max_changes_per_lane: 3,
                global_allowed_layer_mask: 0,
                via_keepout,
            },
            max_crossing_states: 10_000,
            max_layer_states: 50_000,
            max_backbone_candidates: 16,
        }
    }

    #[test]
    fn golden_1_haas_fig2_exact_plan_vias_and_clearance() {
        // Berth arrival order [3,1,4,2] => start_rank -> end_rank permutation = [1, 3, 0, 2]
        let lanes = vec![
            plan_lane("L1", 0, 1, 1, 1, false, true, true),
            plan_lane("L2", 1, 3, 1, 1, false, true, true),
            plan_lane("L3", 2, 0, 1, 1, false, true, true),
            plan_lane("L4", 3, 2, 1, 1, false, true, true),
        ];
        let req = haas_default_request(lanes, vec![1, 2], 4_032_000, vec![]);
        let plan = plan_bus_layers_and_vias(&req).expect("Haas Fig.2 MUST solve cleanly on 2L");

        assert_eq!(plan.permutation, vec![1, 3, 0, 2]);
        assert_eq!(plan.objective.lower_bound_vias, 4);
        assert_eq!(plan.objective.layer_changes, 4);
        assert_eq!(plan.objective.physical_barrels, 4);
        assert!(plan.optimality_proved);

        let u12 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 1, j: 2 }).unwrap().u_nm;
        let u02 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 0, j: 2 }).unwrap().u_nm;
        assert!(u12 < u02, "Haas Fig.2 MUST satisfy t23 < t13 (u12={u12}, u02={u02})");
        for c in &plan.crossings {
            assert_ne!(c.layer_i, c.layer_j, "crossing lanes MUST occupy distinct layers");
        }
        // Pairwise Euclidean via-center distance >= v_v (380_000 nm)
        for a in 0..plan.vias.len() {
            for b in (a + 1)..plan.vias.len() {
                let dx = i128::from(plan.vias[a].x_nm) - i128::from(plan.vias[b].x_nm);
                let dy = i128::from(plan.vias[a].y_nm) - i128::from(plan.vias[b].y_nm);
                assert!(dx * dx + dy * dy >= 380_000i128 * 380_000i128);
            }
        }
    }

    #[test]
    fn golden_2_full_inversion_triple_rejects_illegal_prefix_and_flips_yang_baxter_branch() {
        // Part A: Illegal prefix {(0,2)} violates Papi convex-order closure -> MUST reject!
        assert!(!is_valid_inversion_prefix(&[InversionPair { i: 0, j: 2 }], &[2, 1, 0]));
        assert!(is_valid_inversion_prefix(&[InversionPair { i: 1, j: 2 }], &[2, 1, 0]));

        // Part B: Crossing windows block Branch A (t01 < t02 < t12), forcing Branch B (t12 < t02 < t01)
        let lanes = vec![
            plan_lane("L0", 0, 2, 1, 1, false, true, true),
            plan_lane("L1", 1, 1, 1, 1, false, true, true),
            plan_lane("L2", 2, 0, 1, 1, false, true, true),
        ];
        let mut req = haas_default_request(lanes, vec![1, 2], 4_032_000, vec![]);
        req.crossing_windows = vec![
            CrossingWindowNm { i: 1, j: 2, u_lo_nm: 907_200, u_hi_nm: 1_512_000 },
            CrossingWindowNm { i: 0, j: 2, u_lo_nm: 1_512_000, u_hi_nm: 2_217_600 },
            CrossingWindowNm { i: 0, j: 1, u_lo_nm: 2_217_600, u_hi_nm: 2_822_400 },
        ];
        let plan = plan_bus_layers_and_vias(&req).expect("Branch B MUST solve cleanly in 4 vias");

        let u12 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 1, j: 2 }).unwrap().u_nm;
        let u02 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 0, j: 2 }).unwrap().u_nm;
        let u01 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 0, j: 1 }).unwrap().u_nm;
        assert!(u12 < u02 && u02 < u01, "MUST choose Yang-Baxter Branch B: t12 < t02 < t01");
        assert_eq!(plan.objective.layer_changes, 4);
        assert_eq!(plan.objective.lower_bound_vias, 4);
        assert!(plan.optimality_proved);
    }

    #[test]
    fn golden_3_diff_pair_polarity_swap_reuses_crossing_dive_and_counts_four_barrels() {
        let lanes = vec![
            plan_lane("DP0", 0, 1, 1, 1, true, true, false), // polarity flip!
            plan_lane("SE1", 1, 0, 1, 1, false, true, true),
        ];
        let req = haas_default_request(lanes.clone(), vec![1, 2], 4_032_000, vec![]);
        let plan = plan_bus_layers_and_vias(&req).expect("DP0+SE1 MUST solve with 2 logical dives / 4 barrels");

        // SE1 MUST be backbone so DP0 reuses its mandatory polarity-swap dive to cross SE1!
        assert_eq!(plan.planar_backbone, vec![1]);
        assert_eq!(plan.objective.layer_changes, 2);
        assert_eq!(plan.objective.physical_barrels, 4);
        assert_eq!(plan.vias.len(), 2);
        assert!(
            plan.vias[0].pair_barrel_offset_nm >= 380_000,
            "crossover same-side barrels MUST stagger >= v_v, got {}",
            plan.vias[0].pair_barrel_offset_nm
        );
        assert!(plan.optimality_proved);

        // Negative sub-test: narrow trunk lacks pair via room (D_v + p_pair = 902_000 nm) -> fail-closed NoViaRoom
        let tight_req = haas_default_request(lanes, vec![1, 2], 1_800_000, vec![]);
        assert!(matches!(
            plan_bus_layers_and_vias(&tight_req),
            Err(BusPlanError::NoViaRoom { lane: 0, .. })
        ));
    }

    #[test]
    fn golden_4_k4_central_via_keepout_infeasible_on_2l_and_3l_solves_clean_on_4l() {
        let lanes = vec![
            plan_lane("L0", 0, 3, 1, 1, false, true, true),
            plan_lane("L1", 1, 2, 1, 1, false, true, true),
            plan_lane("L2", 2, 1, 1, 1, false, true, true),
            plan_lane("L3", 3, 0, 1, 1, false, true, true),
        ];
        let mid_keepout = vec![BoundsNm {
            min_x_nm: 1_159_200,
            min_y_nm: -500_000,
            max_x_nm: 2_520_000,
            max_y_nm: 1_500_000,
        }];
        let mk = |layers: Vec<i32>| {
            let mut req = haas_default_request(lanes.clone(), layers, 3_830_400, mid_keepout.clone());
            // Force all 6 K4 crossings inside the via-free central neck
            req.crossing_windows = (0..4)
                .flat_map(|i| {
                    ((i + 1)..4).map(move |j| CrossingWindowNm {
                        i,
                        j,
                        u_lo_nm: 1_209_600,
                        u_hi_nm: 2_469_600,
                    })
                })
                .collect();
            req
        };

        // 2L and 3L MUST prove infeasible across all 16 reduced words (chi(K4) = 4)!
        assert_eq!(plan_bus_layers_and_vias(&mk(vec![1, 2])).unwrap_err(), BusPlanError::NoLayerAssignment);
        assert_eq!(plan_bus_layers_and_vias(&mk(vec![1, 2, 3])).unwrap_err(), BusPlanError::NoLayerAssignment);

        // 4L MUST solve at exact Lemma 1 floor = 6 vias with ZERO vias inside [1_159_200, 2_520_000]!
        let plan4 = plan_bus_layers_and_vias(&mk(vec![1, 2, 3, 4])).expect("4L MUST planarize K4 cleanly");
        assert_eq!(plan4.objective.layer_changes, 6);
        assert_eq!(plan4.objective.physical_barrels, 6);
        assert!(plan4.vias.iter().all(|v| v.u_nm < 1_159_200 || v.u_nm > 2_520_000));
        assert!(plan4.optimality_proved);
        for a in 0..plan4.vias.len() {
            for b in (a + 1)..plan4.vias.len() {
                let dx = i128::from(plan4.vias[a].x_nm) - i128::from(plan4.vias[b].x_nm);
                let dy = i128::from(plan4.vias[a].y_nm) - i128::from(plan4.vias[b].y_nm);
                assert!(dx * dx + dy * dy >= 380_000i128 * 380_000i128);
            }
        }
    }
}
