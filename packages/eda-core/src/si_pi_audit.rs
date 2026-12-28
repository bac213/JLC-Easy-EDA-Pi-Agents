//! Pure safe-Rust (`#![forbid(unsafe_code)]`, 0 external crates) 5-class deterministic SI/PI auditor.
//!
//! Implements the V3 Constitution (Paper 9 §4.5):
//! - Unified 5-state verdict (`Pass`, `Fail`, `Unknown`, `Na`, `Waived`): missing copper/stackup/spec
//!   evidence NEVER impersonates `Pass`.
//! - **R1 (`audit_rc_flow_through`)**: Monotonic arc-length order AND mandatory-node removal BFS to
//!   catch illegal T-branch bypasses around filter/decoupling capacitors.
//! - **R2 (`audit_decoupling_loop`)**: Closed-loop area (`area2` + 3D `A_fan`) with self-intersection
//!   rejection (prevents figure-8 signed-area cancellation hacking) and reference-plane completeness check.
//! - **R3 (`audit_diff_pair`)**: Exact `L+ / L- / ΔL` length matching PLUS order-preserving coupled
//!   parallelism ratio (`2 * Lc / (L+ + L-)`) and longest uncoupled span (catches equal-length uncoupled
//!   or single-side meandered routes).
//! - **R4 (`audit_crystal_guard`)**: Sensitive-zone keepout intrusion + winding-number closed guard-ring
//!   verification (checks ground-net connectivity, simple enclosure `|winding| == 1`, via spacing).
//! - **R5 (`audit_missing_components`)**: Maximum bipartite matching between per-pin demand slots and
//!   installed capacitors/pull-ups (prevents a single distant capacitor from masking multiple IC pins)
//!   plus exact parallel pull-up equivalent resistance `R_eq = 1 / sum(1/R_i)`.


mod components;
mod diff_and_guard;
mod flow_and_loop;
mod geometry;
mod ti_auditors;

#[cfg(test)]
mod tests;

pub use components::{
    audit_missing_components, parallel_resistance_ohm, DemandSlot, InstalledPassive,
    MissingCompAuditResult,
};
pub use diff_and_guard::{
    audit_crystal_guard, audit_diff_pair, CrystalGuardSpec, DiffPairAuditResult,
    DiffPairAuditSpec, DiffSegment, DiffVia, ForeignCopperSegment,
};
pub use flow_and_loop::{
    audit_decoupling_loop, audit_rc_flow_through, CopperEdge, DecouplingLoopSpec,
    RcFlowThroughSpec,
};
pub use geometry::{
    area2_nm2, fan_area_3d_mm2, polygon_self_intersects, verdict_lower_bound_f64,
    verdict_upper_bound_u128, winding_number, AuditFinding, AuditPhase, Point3Nm, Verdict,
};
pub use ti_auditors::{
    audit_diff_crosstalk_and_local_skew, audit_reference_return_path, audit_switching_hot_loop,
    audit_thermal_pad_vias, CrosstalkPeerKind, DiffCrosstalkAndSkewSpec, ForeignNeighborTrace,
    ReferenceReturnSpec, SignalViaTransition, SwitchingHotLoopAudit, SwitchingHotLoopSpec,
    SwitchingTopology, ThermalPadAuditResult, ThermalPadAuditSpec, ThermalViaCandidate, TraceSeg2D,
};
