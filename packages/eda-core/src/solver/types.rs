use std::error::Error;
use std::fmt;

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
    pub(super) fn new(message: impl Into<String>) -> Self {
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
pub(super) enum Side {
    Left = 0,
    Right = 1,
    Bottom = 2,
    Top = 3,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct AxisSpec {
    pub(super) side: Side,
    pub(super) index: usize,
    pub(super) horizontal_normal: bool,
    pub(super) normal_dir: i64, // 1 or -1
}

#[derive(Debug, Clone)]
pub(super) struct PartInfo {
    pub(super) id: String,
    pub(super) bounds: BoundsNm,
    pub(super) pin: PointNm,
    pub(super) target: PointNm,
    pub(super) width: i64,
    pub(super) height: i64,
    pub(super) ref_span: i64,
    pub(super) orig_dx: i64,
    pub(super) orig_dy: i64,
    pub(super) orig_dist_sq: i128,
    pub(super) usable_min_kx: i64,
    pub(super) usable_max_kx: i64,
    pub(super) usable_min_ky: i64,
    pub(super) usable_max_ky: i64,
    pub(super) feasible_min_kx: i64,
    pub(super) feasible_max_kx: i64,
    pub(super) feasible_min_ky: i64,
    pub(super) feasible_max_ky: i64,
    pub(super) side_inward: [i64; 4],
    pub(super) ranked_sides: [Side; 4],
    pub(super) primary_side: Side,
    pub(super) relevant_obstacles: Vec<BoundsNm>,
    pub(super) can_possibly_place: bool,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct PlacedPart {
    pub(super) part_idx: usize,
    pub(super) side: Side,
    pub(super) kx: i64,
    pub(super) ky: i64,
    pub(super) dx_nm: i64,
    pub(super) dy_nm: i64,
    pub(super) bounds: BoundsNm,
    pub(super) pin_x: i64,
    pub(super) pin_y: i64,
    pub(super) dist: f64,
    pub(super) tier_offset: i64,
    pub(super) score: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Interval {
    pub(super) min: i64,
    pub(super) max: i64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Budget {
    pub(super) remaining: usize,
}

#[derive(Debug)]
pub(super) struct SidePlanResult {
    pub(super) placed: Vec<PlacedPart>,
    pub(super) total_score: f64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct FindOptions {
    pub(super) preferred_tangent: Option<f64>,
    pub(super) preferred_normal_edge: Option<i64>,
    pub(super) side_rank_penalty: f64,
    pub(super) stop_on_first: bool,
}

pub(super) struct PreparedProblem {
    pub(super) usable: BoundsNm,
    pub(super) anchor: BoundsNm,
    pub(super) parts: Vec<PartInfo>,
    pub(super) gap_nm: i64,
    pub(super) grid_nm: i64,
    pub(super) max_reach_nm: i64,
}

pub(super) const MAX_ABS_NM: i64 = 100_000_000_000_000; // 1e14
pub(super) const MAX_GRID_STEPS: i128 = 100_000_000_000_000; // 1e14
pub(super) const MAX_ROWS_PER_SIDE: usize = 6;
pub(super) const MAX_NORMAL_LINES: usize = 96;
pub(super) const MAX_TIER_STEPS: i64 = 6;
pub(super) const MAX_CANDIDATE_EVALS: usize = 80_000;
pub(super) const PASS2_RESERVE_EVALS: usize = 12_000;

pub(super) const AXIS_SPECS: [AxisSpec; 4] = [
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
pub(super) fn spec_by_side(side: Side) -> AxisSpec {
    AXIS_SPECS[side as usize]
}
