#![forbid(unsafe_code)]

//! Experimental integer-nanometre translation solver. See README for the reference implementation.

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

mod solver;

pub(crate) use solver::{proper_cross, segment_intersects_box};
pub use solver::{
    solve_peripherals, BoundsNm, Peripheral, PlacementProblem, PointNm, SolverError, Translation,
};

#[cfg(test)]
use solver::{compare_id, is_shorter, round_grid_steps_i128, within_reach};
