#![forbid(unsafe_code)]

//! Multi-layer 3D A* + PathFinder negotiated-congestion router operating on [`VoxelGrid3D`].
//!
//! Features:
//! - Materialized collision: real track width + clearance + through-hole via annular clearance.
//! - Multi-layer support: routes across all signal layers (`TOP`, `BOTTOM`, `INNER_k`) with
//!   configurable via penalty (prefers same-layer direct routing; inserts vias only when needed).
//! - Metric pad escape stubs: connects exact sub-grid pad centers (e.g. 0.4/0.5 mm QFN) cleanly
//!   to the nearest valid 2 mil voxel cell.
//! - PathFinder rip-up & reroute: up to 4 negotiated-congestion iterations converging to 0
//!   foreign-net conflicts on the final hard-check pass.


mod astar;
mod geometry;
mod grid;
mod hints;
mod pipeline;
mod smooth;
mod types;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_features;

// Shared with `smooth.rs` via `super::` without expanding the public API.
use crate::voxel3d::VoxelGrid3D;
use geometry::simplify_collinear;

pub use hints::{bus_plan_default_route_hints, bus_plan_to_route_hints};
pub use pipeline::{route_3d_materialized, route_3d_materialized_with_budget};
pub use types::{
    CoarseMapSpec, MaterializedTrack, MaterializedVia, Obstacle3D, Pad3D, Route3DRequest,
    Route3DResult, RouteConnection, RouteHint3D, SegmentObstacle3D, UnresolvedRoute,
};
