//! Pure-safe-Rust BGA-to-BGA fixed-escape bus crossing & layer-assignment diagnostics (V3.2).
//!
//! Grounded in `arXiv:2610.35601v1` (*Crossing-Aware Planar BGA-to-BGA Bus Routing*)
//! and Wave-3 Stream 1 §3 (`diagnose_bus_window`):
//! - Zero external crates, `#![forbid(unsafe_code)]`, deterministic `O(K^2)` topological diagnostics.
//! - Computes exact inversion set `I`, Longest Increasing Subsequence `LIS(π)`, exact 2-layer
//!   same-side via lower bound `2 * (K - LIS(π))` (Lemma 1), 3-line crossing-order precedence
//!   constraints (`t_ij < t_ik`, etc.), per-lane conflict degrees, and differential chirality
//!   polarity-swap detection (`PolaritySwapRequired`).

mod diagnose;
mod geometry;
mod layers;
mod planner;
mod schedule;
mod types;

#[cfg(test)]
mod tests;

pub use crate::router3d::{bus_plan_default_route_hints, bus_plan_to_route_hints};
pub use self::diagnose::{
    diagnose_bus_window, BusCrossingDiagnosis, BusLane, BusReject, CrossingPrecedence,
    InversionPair, MiddleCrossingDisjunction,
};
pub use self::geometry::is_valid_inversion_prefix;
pub use self::planner::plan_bus_layers_and_vias;
pub use self::types::{
    AxisQ30, BusFrameSpec, BusLayerPlan, BusPlanError, BusPlanLane, BusPlanRequest,
    CrossingWindowNm, LayerRun, LayerRunV2, LayerTransitionRule, PlanObjective, PlannedCrossing,
    PlannedCrossingV2, PlannedLane, SearchStats, ViaAnchor, MAX_BUS_PLAN_LANES, Q30_ONE,
};
