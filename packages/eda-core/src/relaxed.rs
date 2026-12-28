#![forbid(unsafe_code)]

//! Routability-first, engineer-neat peripheral placement solver (`solve_relaxed`).
//!
//! Combines the structural neatness of row-aligned PCB layout (perpendicular orientation,
//! razor-sharp inner-edge alignment, symmetric differential pair cohesion, monotonic
//! target-pin ordering) with breathable routing channels (`comfort_gap_nm`), unobstructed
//! critical exit corridors, and zero greedy `maxNm` veto:
//! 1. **Structured Row Seeding**: assigns each part its canonical perpendicular facing turn
//!    (vertical on Top/Bottom, horizontal on Left/Right), groups symmetric pairs, and packs
//!    Ring 0 / Ring 1 along shared inner-edge baselines using 1D ordered projection.
//! 2. **Row-Preserving Optimization**: runs fast deterministic optimization strictly over
//!    structured moves (1D tangential slide along the row baseline, same-row swap, clean
//!    Ring 0 <-> Ring 1 switch, rigid symmetric pair move) — NEVER 2D random wobble and
//!    NEVER random sideways rotation.
//! 3. **Deterministic Tidy Polish**: snaps every row's inner edges flush, centers unblocked
//!    parts directly over their target IC pads, and equalizes routing channel widths.

mod eval;
mod geom;
mod polish;
mod seed;
mod solver;
mod types;
#[cfg(test)]
mod tests;

pub use self::solver::solve_relaxed;
pub use self::types::{ExitPin, RelaxedMove, RelaxedPart, RelaxedRequest, RelaxedResult, Side};
