use crate::si_pi_audit::DiffPairAuditResult;
use crate::{BoundsNm, PointNm};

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
