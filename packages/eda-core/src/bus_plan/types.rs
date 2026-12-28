use super::diagnose::{BusLane, InversionPair};
use crate::{BoundsNm, PointNm};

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
