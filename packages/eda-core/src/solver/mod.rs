mod candidate;
mod geometry;
mod plan;
mod prepare;
mod types;

pub(crate) use geometry::{proper_cross, segment_intersects_box};
pub use plan::solve_peripherals;
pub use types::{BoundsNm, Peripheral, PlacementProblem, PointNm, SolverError, Translation};

#[cfg(test)]
pub(super) use geometry::{compare_id, is_shorter, round_grid_steps_i128, within_reach};
