//! Pure-safe-Rust obstacle-aware serpentine / differential length tuning MVP (V3.2).
//!
//! Grounded in `arXiv:2407.19195v1` (*Obstacle-Aware Length Matching for Printed Circuit Boards*)
//! and Wave-3 Stream 1 `-Effort max` verification rules:
//! - Zero external crates, `#![forbid(unsafe_code)]`, 100% deterministic integer-nm geometry.
//! - Non-monotonic discrete height scanning across cavity heights (never binary-searching obstacle
//!   clearance, so cavities containing isolated islands that block mid-heights yet permit taller
//!   vaults are cleanly solved).
//! - Concentric 45°-mitered differential pair meanders where `m_out = m_in + floor(p * (2 - sqrt(2)))`
//!   maintains conservative perpendicular edge gap `>= p` across all horizontal, vertical, and 45° segments
//!   while producing identical net length gain on both legs (`ΔL == 0`).
//! - Independent 2×nm verification of same-net non-adjacent self-spacing, obstacle rectangles,
//!   inter-leg clearance, and upgraded R3 `audit_diff_pair` (`commit_ready` + non-degradation).
//! - Atomic fail-closed semantics: any verification failure returns `Err(TuneReject)` untouched.

mod bus_plan;
mod bus_tune;
mod geometry;
mod msdtw;
mod span_tune;
mod stackup;
mod types;
#[cfg(test)]
mod tests;

pub use self::bus_plan::{
    plan_bus_slot_budgets, BusDelayTuneRequest, BusDelayTuneResult, BusLaneTuneKind,
    BusTuneLaneSpec, CavitySplitMode, RegionAllocation, SharedCavityRegion, SlotBudgetPlan,
    TargetDelaySpec, TunedBusLaneOutput,
};
pub use self::bus_tune::{tune_bus_delay_group, verify_group_copper_2x};
pub use self::geometry::{polyline_length_bounds_nm, verify_polyline_geometry_2x};
pub use self::msdtw::{msdtw_match_diff_pair_centerline, MsdtwCenterlineResult};
pub use self::span_tune::{tune_diff_pair_span, tune_single_span};
pub use self::stackup::{
    compute_route_delay_fs, delay_fs_per_mm_bounds_from_er_milli, DelayBoundsFs, FixedCopperRun,
    FixedViaTransition, JlcpcbStackupPreset, LayerPropagationKind, LayerStackupTiming,
    LayerTimingEntry, TuneRejectV2, ViaDelayModel, DEFAULT_MICROSTRIP_FS_PER_MM,
    DEFAULT_STRIPLINE_FS_PER_MM, DEFAULT_VIA_BARREL_FS_PER_MM, DEFAULT_VIA_PAD_CAP_FS,
};
pub use self::types::{
    DiffTuneRequest, DiffTuneResult, SingleTuneRequest, SingleTuneResult, TuneReject, TuningZone,
};
