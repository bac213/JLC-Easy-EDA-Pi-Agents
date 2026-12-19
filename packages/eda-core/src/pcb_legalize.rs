//! Pure safe-Rust (`#![forbid(unsafe_code)]`, 0 external crates) rotation- & layer-aware
//! PCB hard legalization projector (`C_PCB`) and independent full-layout verifier.
//!
//! Implements the V3 Constitution (Paper 7 §4.1 & §4.4):
//! - Canonical right-handed integer-nanometre coordinates (`i64`, `i128` checked math).
//! - Joint discrete pose token `z = k + 4*b` (`k in 0..4` CCW 90-deg turns, `b in 0..2` Top/Bottom),
//!   with exact transform `A_z = R(k*pi/2) * M^b` (mirror X first, then CCW rotate).
//! - Rotation- & layer-aware candidate search (in-place 90-deg turn, target-pad-anchored turn/flip,
//!   grid-aligned rings with exact Euclidean rounding, via-witness verification for bottom flips).
//! - Independent full-board verifier checking ID completeness, locks, polygon board/holes/keepouts,
//!   layer-masked clearances, RC flow-through monotonic pad order, and differential pair corridors.

use std::collections::{BTreeMap, BTreeSet};

use crate::{BoundsNm, PointNm};

/// Maximum allowed absolute coordinate (1000 m in nm) to guarantee overflow-free `i128` math.
pub const MAX_COORD_NM: i64 = 1_000_000_000_000;

/// Bitmask for physical PCB side occupancy.
pub const LAYER_TOP: u8 = 0b01;
pub const LAYER_BOTTOM: u8 = 0b10;
pub const LAYER_THROUGH: u8 = 0b11;

/// Joint discrete orthogonal pose token `z = k + 4*b` (`0..=7`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PoseToken(pub u8);

impl PoseToken {
    #[inline]
    pub const fn new(rot_quarter_ccw: u8, bottom: bool) -> Option<Self> {
        if rot_quarter_ccw >= 4 {
            return None;
        }
        Some(Self(rot_quarter_ccw + if bottom { 4 } else { 0 }))
    }

    #[inline]
    pub const fn is_valid(self) -> bool {
        self.0 < 8
    }

    #[inline]
    pub const fn rot_quarter(self) -> u8 {
        self.0 & 3
    }

    #[inline]
    pub const fn is_bottom(self) -> bool {
        (self.0 & 4) != 0
    }

    #[inline]
    pub const fn layer_bit(self) -> u8 {
        if self.is_bottom() {
            LAYER_BOTTOM
        } else {
            LAYER_TOP
        }
    }

    /// Group composition under the dihedral rule `M * R_k = R_{-k} * M`:
    /// applying `other` first, then `self`: `A_self * A_other = A_{compose}`.
    #[inline]
    pub const fn compose(self, other: PoseToken) -> Option<PoseToken> {
        if !self.is_valid() || !other.is_valid() {
            return None;
        }
        let k1 = self.rot_quarter();
        let b1 = (self.0 >> 2) & 1;
        let k2 = other.rot_quarter();
        let b2 = (other.0 >> 2) & 1;
        // R(k1) M^{b1} R(k2) M^{b2} = R(k1 + (-1)^{b1} * k2) M^{b1 ^ b2}
        let k_out = if b1 == 0 {
            (k1 + k2) & 3
        } else {
            (k1 + 4 - k2) & 3
        };
        let b_out = b1 ^ b2;
        Some(PoseToken(k_out | (b_out << 2)))
    }
}

/// Transform a library-local point `d` by pose `z` (`A_z = R(k*pi/2) * M^b`) and translate by `origin`.
/// Returns `None` on invalid pose or coordinate/overflow violation.
#[inline]
pub fn world_pad(origin: PointNm, local_offset: PointNm, z: u8) -> Option<PointNm> {
    if z >= 8 {
        return None;
    }
    if origin.x_nm.unsigned_abs() > MAX_COORD_NM as u64
        || origin.y_nm.unsigned_abs() > MAX_COORD_NM as u64
        || local_offset.x_nm.unsigned_abs() > MAX_COORD_NM as u64
        || local_offset.y_nm.unsigned_abs() > MAX_COORD_NM as u64
    {
        return None;
    }
    let mut x = i128::from(local_offset.x_nm);
    let y = i128::from(local_offset.y_nm);
    if (z & 4) != 0 {
        x = -x;
    }
    let (rx, ry) = match z & 3 {
        0 => (x, y),
        1 => (-y, x),
        2 => (-x, -y),
        _ => (y, -x),
    };
    let wx = i128::from(origin.x_nm).checked_add(rx)?;
    let wy = i128::from(origin.y_nm).checked_add(ry)?;
    let wx64 = i64::try_from(wx).ok()?;
    let wy64 = i64::try_from(wy).ok()?;
    if wx64.unsigned_abs() > MAX_COORD_NM as u64 || wy64.unsigned_abs() > MAX_COORD_NM as u64 {
        return None;
    }
    Some(PointNm {
        x_nm: wx64,
        y_nm: wy64,
    })
}

/// Transform a library-local axis-aligned box by pose `z` and translate by `origin`.
pub fn transform_bounds(origin: PointNm, local_box: BoundsNm, z: u8) -> Option<BoundsNm> {
    if local_box.min_x_nm > local_box.max_x_nm || local_box.min_y_nm > local_box.max_y_nm {
        return None;
    }
    let corners = [
        PointNm { x_nm: local_box.min_x_nm, y_nm: local_box.min_y_nm },
        PointNm { x_nm: local_box.max_x_nm, y_nm: local_box.min_y_nm },
        PointNm { x_nm: local_box.min_x_nm, y_nm: local_box.max_y_nm },
        PointNm { x_nm: local_box.max_x_nm, y_nm: local_box.max_y_nm },
    ];
    let mut min_x = i64::MAX;
    let mut min_y = i64::MAX;
    let mut max_x = i64::MIN;
    let mut max_y = i64::MIN;
    for c in corners {
        let p = world_pad(origin, c, z)?;
        min_x = min_x.min(p.x_nm);
        min_y = min_y.min(p.y_nm);
        max_x = max_x.max(p.x_nm);
        max_y = max_y.max(p.y_nm);
    }
    Some(BoundsNm {
        min_x_nm: min_x,
        min_y_nm: min_y,
        max_x_nm: max_x,
        max_y_nm: max_y,
    })
}

/// Exact overflow-safe separating-axis check for two AABBs with non-negative gap.
/// Allows touching at exact `gap_nm` (`<=`). For strict clearance, pass `gap_nm + 1`.
#[inline]
pub fn separated(a: BoundsNm, b: BoundsNm, gap_nm: i64) -> bool {
    if gap_nm < 0 {
        return false;
    }
    let g = i128::from(gap_nm);
    i128::from(a.max_x_nm) + g <= i128::from(b.min_x_nm)
        || i128::from(b.max_x_nm) + g <= i128::from(a.min_x_nm)
        || i128::from(a.max_y_nm) + g <= i128::from(b.min_y_nm)
        || i128::from(b.max_y_nm) + g <= i128::from(a.min_y_nm)
}

/// Snap an integer coordinate onto a grid with exact Euclidean rounding (safe for negative coordinates).
#[inline]
pub fn snap_to_grid_euclid(val_nm: i64, origin_nm: i64, grid_nm: i64) -> Option<i64> {
    if grid_nm <= 0 {
        return None;
    }
    let rel = i128::from(val_nm) - i128::from(origin_nm);
    let g = i128::from(grid_nm);
    let half = g / 2;
    let snapped_idx = (rel + half).div_euclid(g);
    let out = i128::from(origin_nm).checked_add(snapped_idx.checked_mul(g)?)?;
    i64::try_from(out).ok()
}

/// Point-in-polygon (ray casting) with exact boundary inclusion (`i128` cross products).
pub fn point_in_or_on_polygon(pt: PointNm, poly: &[PointNm]) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let px = i128::from(pt.x_nm);
    let py = i128::from(pt.y_nm);
    let mut inside = false;
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        let ax = i128::from(a.x_nm);
        let ay = i128::from(a.y_nm);
        let bx = i128::from(b.x_nm);
        let by = i128::from(b.y_nm);
        // On-segment check
        let cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        if cross == 0
            && px >= ax.min(bx)
            && px <= ax.max(bx)
            && py >= ay.min(by)
            && py <= ay.max(by)
        {
            return true;
        }
        // Standard half-open vertical ray crossing
        let cond = (ay > py) != (by > py);
        if cond {
            // Compare px < ax + (py - ay) * (bx - ax) / (by - ay) without floating point
            let dy = by - ay;
            let lhs = (px - ax) * dy;
            let rhs = (py - ay) * (bx - ax);
            if (dy > 0 && lhs < rhs) || (dy < 0 && lhs > rhs) {
                inside = !inside;
            }
        }
    }
    inside
}

/// Strictly inside polygon (excluding boundary).
fn point_strictly_inside_polygon(pt: PointNm, poly: &[PointNm]) -> bool {
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let px = i128::from(pt.x_nm);
    let py = i128::from(pt.y_nm);
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        let ax = i128::from(a.x_nm);
        let ay = i128::from(a.y_nm);
        let bx = i128::from(b.x_nm);
        let by = i128::from(b.y_nm);
        let cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        if cross == 0
            && px >= ax.min(bx)
            && px <= ax.max(bx)
            && py >= ay.min(by)
            && py <= ay.max(by)
        {
            return false;
        }
    }
    point_in_or_on_polygon(pt, poly)
}

#[inline]
fn orient128(a: PointNm, b: PointNm, c: PointNm) -> i128 {
    let x1 = i128::from(b.x_nm) - i128::from(a.x_nm);
    let y1 = i128::from(b.y_nm) - i128::from(a.y_nm);
    let x2 = i128::from(c.x_nm) - i128::from(a.x_nm);
    let y2 = i128::from(c.y_nm) - i128::from(a.y_nm);
    x1 * y2 - y1 * x2
}

#[inline]
fn segs_properly_cross(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> bool {
    let o1 = orient128(a, b, c);
    let o2 = orient128(a, b, d);
    let o3 = orient128(c, d, a);
    let o4 = orient128(c, d, b);
    ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
}

/// Exact point-in-polygon query on 2x-scaled `i128` coordinates (zero half-nm truncation for odd box midpoints).
/// Returns `(in_or_on, strictly_inside)`.
fn point_in_polygon_2x(px2: i128, py2: i128, poly: &[PointNm]) -> (bool, bool) {
    let n = poly.len();
    if n < 3 {
        return (false, false);
    }
    let mut inside = false;
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        let ax = i128::from(a.x_nm) * 2;
        let ay = i128::from(a.y_nm) * 2;
        let bx = i128::from(b.x_nm) * 2;
        let by = i128::from(b.y_nm) * 2;
        let cross = (bx - ax) * (py2 - ay) - (by - ay) * (px2 - ax);
        if cross == 0
            && px2 >= ax.min(bx)
            && px2 <= ax.max(bx)
            && py2 >= ay.min(by)
            && py2 <= ay.max(by)
        {
            return (true, false);
        }
        let cond = (ay > py2) != (by > py2);
        if cond {
            let dy = by - ay;
            let lhs = (px2 - ax) * dy;
            let rhs = (py2 - ay) * (bx - ax);
            if (dy > 0 && lhs < rhs) || (dy < 0 && lhs > rhs) {
                inside = !inside;
            }
        }
    }
    (inside, inside)
}

/// Exact rational Liang-Barsky test: does closed segment `(p, q)` intersect the OPEN rectangle
/// `(b.min_x_nm, b.max_x_nm) x (b.min_y_nm, b.max_y_nm)`? Zero floating-point, zero division.
fn seg_intersects_open_box(p: PointNm, q: PointNm, b: BoundsNm) -> bool {
    let px = i128::from(p.x_nm);
    let py = i128::from(p.y_nm);
    let qx = i128::from(q.x_nm);
    let qy = i128::from(q.y_nm);
    let x0 = i128::from(b.min_x_nm);
    let x1 = i128::from(b.max_x_nm);
    let y0 = i128::from(b.min_y_nm);
    let y1 = i128::from(b.max_y_nm);

    let mut lo_n: i128 = 0;
    let mut lo_d: i128 = 1;
    let mut lo_open = false;
    let mut hi_n: i128 = 1;
    let mut hi_d: i128 = 1;
    let mut hi_open = false;

    for &(pa, da, lo_b, hi_b) in &[(px, qx - px, x0, x1), (py, qy - py, y0, y1)] {
        if da == 0 {
            if pa <= lo_b || pa >= hi_b {
                return false;
            }
            continue;
        }
        let (a_n, b_n, den) = if da > 0 {
            (lo_b - pa, hi_b - pa, da)
        } else {
            (pa - hi_b, pa - lo_b, -da)
        };
        let cmp_lo = a_n * lo_d - lo_n * den;
        if cmp_lo > 0 {
            lo_n = a_n;
            lo_d = den;
            lo_open = true;
        } else if cmp_lo == 0 {
            lo_open = true;
        }
        let cmp_hi = b_n * hi_d - hi_n * den;
        if cmp_hi < 0 {
            hi_n = b_n;
            hi_d = den;
            hi_open = true;
        } else if cmp_hi == 0 {
            hi_open = true;
        }
    }

    let lhs = lo_n * hi_d;
    let rhs = hi_n * lo_d;
    lhs < rhs || (lhs == rhs && !lo_open && !hi_open)
}

/// Exact O(|outer| + sum |holes|) check that an AABB lies completely inside a (possibly concave)
/// board outer polygon and has zero interior overlap with all interior cutout polygons (holes/slots).
/// Uses connected-open-box Jordan theorem: for non-degenerate `R`, `int(R) ∩ ∂P = ∅` implies `int(R)`
/// lies entirely on one side of `P`, completely determined by exact 2x-scaled center point-in-polygon.
pub fn box_inside_board_polygon(b: BoundsNm, outer: &[PointNm], holes: &[Vec<PointNm>]) -> bool {
    if b.min_x_nm > b.max_x_nm || b.min_y_nm > b.max_y_nm || outer.len() < 3 {
        return false;
    }
    let cx2 = i128::from(b.min_x_nm) + i128::from(b.max_x_nm);
    let cy2 = i128::from(b.min_y_nm) + i128::from(b.max_y_nm);

    // Non-degenerate 2D AABB: exact O(N) open-box intersection + 2x center test
    if b.min_x_nm < b.max_x_nm && b.min_y_nm < b.max_y_nm {
        let (_, center_strict_in_outer) = point_in_polygon_2x(cx2, cy2, outer);
        if !center_strict_in_outer {
            return false;
        }
        for i in 0..outer.len() {
            if seg_intersects_open_box(outer[i], outer[(i + 1) % outer.len()], b) {
                return false;
            }
        }
        for hole in holes {
            if hole.len() < 3 {
                continue;
            }
            let (_, center_strict_in_hole) = point_in_polygon_2x(cx2, cy2, hole);
            if center_strict_in_hole {
                return false;
            }
            for i in 0..hole.len() {
                if seg_intersects_open_box(hole[i], hole[(i + 1) % hole.len()], b) {
                    return false;
                }
            }
        }
        return true;
    }

    // Degenerate point or 1D segment fallback (exact 2x midpoint + endpoint checks)
    let p0 = PointNm { x_nm: b.min_x_nm, y_nm: b.min_y_nm };
    let p1 = PointNm { x_nm: b.max_x_nm, y_nm: b.max_y_nm };
    let (mid_in_outer, _) = point_in_polygon_2x(cx2, cy2, outer);
    if !point_in_or_on_polygon(p0, outer) || !point_in_or_on_polygon(p1, outer) || !mid_in_outer {
        return false;
    }
    if p0 != p1 {
        for i in 0..outer.len() {
            if segs_properly_cross(outer[i], outer[(i + 1) % outer.len()], p0, p1) {
                return false;
            }
        }
    }
    for hole in holes {
        if hole.len() < 3 {
            continue;
        }
        let (_, mid_strict_in_hole) = point_in_polygon_2x(cx2, cy2, hole);
        if point_strictly_inside_polygon(p0, hole)
            || point_strictly_inside_polygon(p1, hole)
            || mid_strict_in_hole
        {
            return false;
        }
        if p0 != p1 {
            for i in 0..hole.len() {
                if segs_properly_cross(hole[i], hole[(i + 1) % hole.len()], p0, p1) {
                    return false;
                }
            }
        }
    }
    true
}

/// Library pad definition in component-local coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalPad {
    pub pad_id: String,
    pub net: String,
    pub offset: PointNm,
    pub is_through_hole: bool,
}

/// Fixed obstacle or keepout region on the board.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FixedObstacleV2 {
    pub id: String,
    pub bounds: BoundsNm,
    /// Bitmask of occupied sides (`LAYER_TOP`, `LAYER_BOTTOM`, `LAYER_THROUGH`).
    pub layer_mask: u8,
    pub blocks_via: bool,
}

/// Board outline & keepouts for V2 legalization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoardV2 {
    /// Outer polygon vertices in CCW/CW order (if empty, `usable_rect` is used).
    pub outer_polygon: Vec<PointNm>,
    /// Optional interior cutouts/holes.
    pub holes: Vec<Vec<PointNm>>,
    /// Rectangular fallback usable region (also fast bounding check).
    pub usable_rect: BoundsNm,
    pub edge_clearance_nm: i64,
    pub part_clearance_nm: i64,
    pub via_radius_nm: i64,
    pub via_clearance_nm: i64,
    pub grid_origin: PointNm,
    pub grid_nm: i64,
}

/// Movable or locked part specification with library geometry and allowed pose bitmask.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartV2 {
    pub id: String,
    /// Initial/proposed origin in world nm.
    pub proposed_origin: PointNm,
    /// Initial/proposed pose token `0..=7`.
    pub proposed_pose: u8,
    /// Bitmask of statically legal poses (`bit z` allows `PoseToken(z)`).
    pub legal_pose_mask: u8,
    pub locked: bool,
    pub is_through_hole: bool,
    pub local_courtyard: BoundsNm,
    pub pads: Vec<LocalPad>,
    /// Optional primary target anchor pad for proximity & pad-anchored rotation candidates.
    pub target_pad_id: Option<String>,
    pub target_anchor_pt: Option<PointNm>,
    pub target_anchor_layer: u8, // LAYER_TOP or LAYER_BOTTOM
    pub max_target_reach_nm: Option<i64>,
    /// Whether bottom-side assembly is approved for this part.
    pub allow_bottom_flip: bool,
}

/// Ordered RC flow-through chain constraint (e.g. `IC.pin -> C85.1 -> C83.1 -> R30.1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlowChainSpec {
    pub id: String,
    pub anchor_pt: PointNm,
    /// Outward axis vector `(ex, ey)` (integer direction, need not be unit length).
    pub axis: PointNm,
    /// Ordered sequence of `(part_id, pad_id)` that must advance monotonically along `axis`.
    pub hops: Vec<(String, String)>,
    pub min_step_nm: i64,
    pub max_lateral_nm: i64,
}

/// Differential pair symmetry & corridor constraint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffPairSpec {
    pub id: String,
    pub pos_part: String,
    pub pos_pad: String,
    pub neg_part: String,
    pub neg_pad: String,
    /// Transverse axis `(tx, ty)` along which `(pos - neg)` must maintain positive sign.
    pub transverse_axis: PointNm,
    pub min_pitch_nm: i64,
    pub max_pitch_nm: i64,
    pub require_same_side: bool,
}

#[derive(Debug, Clone)]
pub struct LegalizeRequest {
    pub board: BoardV2,
    pub obstacles: Vec<FixedObstacleV2>,
    pub parts: Vec<PartV2>,
    pub flow_chains: Vec<FlowChainSpec>,
    pub diff_pairs: Vec<DiffPairSpec>,
    pub search_radius_nm: i64,
    pub max_candidates_per_part: usize,
    pub max_total_checks: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegalizedPose {
    pub id: String,
    pub origin: PointNm,
    pub pose: u8,
    pub world_courtyard: BoundsNm,
    pub layer_mask: u8,
    pub via_witness: Option<PointNm>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LegalizeStatus {
    Feasible,
    NoLegalPlacement,
    Unsupported(String),
    BudgetExceeded,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegalizeResult {
    pub status: LegalizeStatus,
    pub placements: Vec<LegalizedPose>,
    pub checks_used: usize,
    pub violations: Vec<String>,
}

#[inline]
fn part_layer_mask(part: &PartV2, pose: u8) -> u8 {
    if part.is_through_hole || part.pads.iter().any(|p| p.is_through_hole) {
        LAYER_THROUGH
    } else if (pose & 4) != 0 {
        LAYER_BOTTOM
    } else {
        LAYER_TOP
    }
}

fn inset_rect(r: BoundsNm, margin: i64) -> Option<BoundsNm> {
    let out = BoundsNm {
        min_x_nm: r.min_x_nm.checked_add(margin)?,
        min_y_nm: r.min_y_nm.checked_add(margin)?,
        max_x_nm: r.max_x_nm.checked_sub(margin)?,
        max_y_nm: r.max_y_nm.checked_sub(margin)?,
    };
    if out.min_x_nm > out.max_x_nm || out.min_y_nm > out.max_y_nm {
        None
    } else {
        Some(out)
    }
}

fn box_fits_board(courtyard: BoundsNm, board: &BoardV2) -> bool {
    let Some(usable) = inset_rect(board.usable_rect, board.edge_clearance_nm) else {
        return false;
    };
    if courtyard.min_x_nm < usable.min_x_nm
        || courtyard.max_x_nm > usable.max_x_nm
        || courtyard.min_y_nm < usable.min_y_nm
        || courtyard.max_y_nm > usable.max_y_nm
    {
        return false;
    }
    if !board.outer_polygon.is_empty() {
        // Inflate courtyard by edge clearance to verify clearance against concave outer/hole edges.
        let inflated = BoundsNm {
            min_x_nm: courtyard.min_x_nm.saturating_sub(board.edge_clearance_nm),
            min_y_nm: courtyard.min_y_nm.saturating_sub(board.edge_clearance_nm),
            max_x_nm: courtyard.max_x_nm.saturating_add(board.edge_clearance_nm),
            max_y_nm: courtyard.max_y_nm.saturating_add(board.edge_clearance_nm),
        };
        if !box_inside_board_polygon(inflated, &board.outer_polygon, &board.holes) {
            return false;
        }
    }
    true
}

fn find_via_witness(
    pad_pt: PointNm,
    board: &BoardV2,
    obstacles: &[FixedObstacleV2],
    placed: &[LegalizedPose],
    ignore_part_id: &str,
) -> Option<PointNm> {
    let r = board.via_radius_nm.max(1);
    let gap = board.via_clearance_nm.max(0);
    let step = board.grid_nm.max(100_000);
    // Search immediate legal via positions around the target pad (not via-in-pad by default: ring 1..=4)
    for ring in 1..=4i64 {
        let d = ring * (r + gap).max(step);
        let offsets = [
            (d, 0),
            (-d, 0),
            (0, d),
            (0, -d),
            (d, d),
            (-d, d),
            (d, -d),
            (-d, -d),
        ];
        for (ox, oy) in offsets {
            let Some(vx) = snap_to_grid_euclid(pad_pt.x_nm.saturating_add(ox), board.grid_origin.x_nm, board.grid_nm) else {
                continue;
            };
            let Some(vy) = snap_to_grid_euclid(pad_pt.y_nm.saturating_add(oy), board.grid_origin.y_nm, board.grid_nm) else {
                continue;
            };
            let vbox = BoundsNm {
                min_x_nm: vx - r,
                min_y_nm: vy - r,
                max_x_nm: vx + r,
                max_y_nm: vy + r,
            };
            if !box_fits_board(vbox, board) {
                continue;
            }
            // Through-hole via must clear all via-blocking obstacles & other placed parts
            let obs_ok = obstacles.iter().all(|o| {
                if !o.blocks_via {
                    return true;
                }
                separated(vbox, o.bounds, gap)
            });
            if !obs_ok {
                continue;
            }
            let part_ok = placed.iter().all(|p| {
                if p.id == ignore_part_id {
                    return true;
                }
                separated(vbox, p.world_courtyard, gap)
            });
            if part_ok {
                return Some(PointNm { x_nm: vx, y_nm: vy });
            }
        }
    }
    None
}

fn find_pad_world(part: &PartV2, origin: PointNm, pose: u8, pad_id: &str) -> Option<PointNm> {
    let lp = part.pads.iter().find(|p| p.pad_id == pad_id)?;
    world_pad(origin, lp.offset, pose)
}

#[inline]
fn dist_sq_i128(a: PointNm, b: PointNm) -> i128 {
    let dx = i128::from(a.x_nm) - i128::from(b.x_nm);
    let dy = i128::from(a.y_nm) - i128::from(b.y_nm);
    dx * dx + dy * dy
}

#[inline]
fn manhattan_i128(a: PointNm, b: PointNm) -> i128 {
    (i128::from(a.x_nm) - i128::from(b.x_nm)).abs() + (i128::from(a.y_nm) - i128::from(b.y_nm)).abs()
}

/// Independent full-board verifier: reconstructs every part from library definitions and verifies
/// ID completeness, locks, allowed poses, board/hole boundaries, layer-masked clearances, via witnesses,
/// RC flow-through monotonicity, and differential pair corridors.
pub fn verify_pcb_layout(req: &LegalizeRequest, placements: &[LegalizedPose]) -> Vec<String> {
    let mut violations = Vec::new();
    let expected_ids: BTreeSet<&str> = req.parts.iter().map(|p| p.id.as_str()).collect();
    if expected_ids.len() != req.parts.len() {
        violations.push("duplicate part IDs in request".to_string());
    }
    let mut by_id: BTreeMap<&str, (&PartV2, &LegalizedPose)> = BTreeMap::new();
    for pl in placements {
        let Some(spec) = req.parts.iter().find(|p| p.id == pl.id) else {
            violations.push(format!("unexpected part ID in output: {}", pl.id));
            continue;
        };
        if by_id.insert(pl.id.as_str(), (spec, pl)).is_some() {
            violations.push(format!("duplicate part ID in output: {}", pl.id));
        }
    }
    for id in &expected_ids {
        if !by_id.contains_key(id) {
            violations.push(format!("missing part in output: {}", id));
        }
    }
    if !violations.is_empty() {
        return violations;
    }

    let gap = req.board.part_clearance_nm;
    let mut reconstructed: Vec<(&PartV2, &LegalizedPose, BoundsNm, u8)> = Vec::with_capacity(req.parts.len());

    for spec in &req.parts {
        let pl = by_id[spec.id.as_str()].1;
        if pl.pose >= 8 {
            violations.push(format!("invalid pose token {} on {}", pl.pose, spec.id));
            continue;
        }
        if (spec.legal_pose_mask & (1u8 << pl.pose)) == 0 {
            violations.push(format!("disallowed pose {} on {}", pl.pose, spec.id));
        }
        if (pl.pose & 4) != 0 && !spec.allow_bottom_flip && !spec.locked {
            violations.push(format!("unapproved bottom flip on {}", spec.id));
        }
        if spec.locked && (pl.origin != spec.proposed_origin || pl.pose != spec.proposed_pose) {
            violations.push(format!("locked part {} drifted", spec.id));
        }
        let Some(box_nm) = transform_bounds(pl.origin, spec.local_courtyard, pl.pose) else {
            violations.push(format!("geometry overflow on {}", spec.id));
            continue;
        };
        if box_nm != pl.world_courtyard {
            violations.push(format!("courtyard mismatch on {}", spec.id));
        }
        if !spec.locked && !box_fits_board(box_nm, &req.board) {
            violations.push(format!("part {} violates board outline/cutout clearance", spec.id));
        }
        let mask = part_layer_mask(spec, pl.pose);
        for obs in &req.obstacles {
            if (obs.layer_mask & mask) != 0 && !separated(box_nm, obs.bounds, gap) {
                violations.push(format!("part {} collides with obstacle {}", spec.id, obs.id));
            }
        }
        // Check target reach & cross-side via witness
        if let (Some(pid), Some(anchor)) = (&spec.target_pad_id, spec.target_anchor_pt) {
            match find_pad_world(spec, pl.origin, pl.pose, pid) {
                Some(wpad) => {
                    if let Some(max_r) = spec.max_target_reach_nm {
                        let mr = i128::from(max_r);
                        if dist_sq_i128(wpad, anchor) > mr * mr {
                            violations.push(format!("part {} exceeds max reach to anchor", spec.id));
                        }
                    }
                    let need_via = !spec.is_through_hole
                        && spec.target_anchor_layer != 0
                        && (mask & spec.target_anchor_layer) == 0;
                    if need_via && !spec.locked {
                        match pl.via_witness {
                            None => violations.push(format!("cross-side part {} missing via witness", spec.id)),
                            Some(vp) => {
                                let r = req.board.via_radius_nm.max(1);
                                let vbox = BoundsNm {
                                    min_x_nm: vp.x_nm - r,
                                    min_y_nm: vp.y_nm - r,
                                    max_x_nm: vp.x_nm + r,
                                    max_y_nm: vp.y_nm + r,
                                };
                                if !box_fits_board(vbox, &req.board)
                                    || req.obstacles.iter().any(|o| {
                                        o.blocks_via
                                            && !separated(vbox, o.bounds, req.board.via_clearance_nm)
                                    })
                                {
                                    violations.push(format!("part {} via witness invalid", spec.id));
                                }
                            }
                        }
                    }
                }
                None => violations.push(format!("target pad {} missing on {}", pid, spec.id)),
            }
        }
        reconstructed.push((spec, pl, box_nm, mask));
    }

    // Pairwise part-part layer-masked clearance check
    for i in 0..reconstructed.len() {
        for j in (i + 1)..reconstructed.len() {
            let (si, _, bi, mi) = reconstructed[i];
            let (sj, _, bj, mj) = reconstructed[j];
            if (mi & mj) != 0 && !separated(bi, bj, gap) {
                violations.push(format!("collision between {} and {}", si.id, sj.id));
            }
        }
    }

    // V3.2 fix (Wave-3 S2 §3.2): order-independent final via-witness verification against ALL
    // final placed other parts' courtyards AND pairwise via-to-via spacing!
    let mut final_vias: Vec<(&str, BoundsNm)> = Vec::new();
    let vr = req.board.via_radius_nm.max(1);
    let vg = req.board.via_clearance_nm;
    for &(si, pl, _, _) in &reconstructed {
        if let Some(vp) = pl.via_witness {
            let vbox = BoundsNm {
                min_x_nm: vp.x_nm - vr,
                min_y_nm: vp.y_nm - vr,
                max_x_nm: vp.x_nm + vr,
                max_y_nm: vp.y_nm + vr,
            };
            for &(sj, _, bj, _) in &reconstructed {
                if sj.id == si.id {
                    continue;
                }
                if !separated(vbox, bj, vg) {
                    violations.push(format!(
                        "part {} via witness collides with final placed part {}",
                        si.id, sj.id
                    ));
                }
            }
            for &(other_id, other_vbox) in &final_vias {
                if !separated(vbox, other_vbox, vg) {
                    violations.push(format!(
                        "via witnesses of {} and {} collide",
                        other_id, si.id
                    ));
                }
            }
            final_vias.push((si.id.as_str(), vbox));
        }
    }

    // RC flow-through chain monotonicity (on real transformed pads, NOT centroids)
    for chain in &req.flow_chains {
        let ax = i128::from(chain.axis.x_nm);
        let ay = i128::from(chain.axis.y_nm);
        let axis_norm_sq = ax * ax + ay * ay;
        if axis_norm_sq == 0 {
            continue;
        }
        let mut prev_proj: Option<i128> = Some(0);
        for (part_id, pad_id) in &chain.hops {
            let Some(&(spec, pl)) = by_id.get(part_id.as_str()) else {
                violations.push(format!("chain {} references missing part {}", chain.id, part_id));
                break;
            };
            let Some(wpad) = find_pad_world(spec, pl.origin, pl.pose, pad_id) else {
                violations.push(format!("chain {} missing pad {}.{}", chain.id, part_id, pad_id));
                break;
            };
            let dx = i128::from(wpad.x_nm) - i128::from(chain.anchor_pt.x_nm);
            let dy = i128::from(wpad.y_nm) - i128::from(chain.anchor_pt.y_nm);
            // Signed projection scaled by |axis|
            let proj = dx * ax + dy * ay;
            let lat = (dx * (-ay) + dy * ax).abs();
            // Compare squared to avoid sqrt: lat^2 <= max_lateral^2 * axis_norm_sq
            let max_lat = i128::from(chain.max_lateral_nm);
            if lat * lat > max_lat * max_lat * axis_norm_sq {
                violations.push(format!("chain {} hop {}.{} exceeds lateral corridor", chain.id, part_id, pad_id));
            }
            if let Some(pp) = prev_proj {
                let delta = proj - pp;
                let min_s = i128::from(chain.min_step_nm);
                if delta < 0 || (min_s > 0 && delta * delta < min_s * min_s * axis_norm_sq) {
                    violations.push(format!("chain {} non-monotonic hop {}.{}", chain.id, part_id, pad_id));
                }
            }
            prev_proj = Some(proj);
        }
    }

    // Differential pair symmetry & pitch check
    for dp in &req.diff_pairs {
        let (Some(&(sp, plp)), Some(&(sn, pln))) = (by_id.get(dp.pos_part.as_str()), by_id.get(dp.neg_part.as_str())) else {
            violations.push(format!("diff pair {} references missing part", dp.id));
            continue;
        };
        if dp.require_same_side && (plp.pose & 4) != (pln.pose & 4) {
            violations.push(format!("diff pair {} split across sides", dp.id));
        }
        let (Some(pp), Some(pn)) = (
            find_pad_world(sp, plp.origin, plp.pose, &dp.pos_pad),
            find_pad_world(sn, pln.origin, pln.pose, &dp.neg_pad),
        ) else {
            violations.push(format!("diff pair {} missing pads", dp.id));
            continue;
        };
        let tx = i128::from(dp.transverse_axis.x_nm);
        let ty = i128::from(dp.transverse_axis.y_nm);
        let dx = i128::from(pp.x_nm) - i128::from(pn.x_nm);
        let dy = i128::from(pp.y_nm) - i128::from(pn.y_nm);
        if tx != 0 || ty != 0 {
            if dx * tx + dy * ty <= 0 {
                violations.push(format!("diff pair {} inverted polarity along transverse axis", dp.id));
            }
        }
        let d2 = dx * dx + dy * dy;
        let min_p = i128::from(dp.min_pitch_nm);
        let max_p = i128::from(dp.max_pitch_nm);
        if d2 < min_p * min_p || d2 > max_p * max_p {
            violations.push(format!("diff pair {} pitch out of window", dp.id));
        }
    }

    violations
}

/// Generate rotation- & layer-aware candidates for a single part:
/// 1) In-place rotations/flips (prefer turning 90° or flipping over pushing far away!)
/// 2) Target-pad-anchored rotations/flips (keep target pad close to anchor while rotating!)
/// 3) Grid-aligned expanding rings around proposed origin (exact Euclidean grid snap, no parity skip)
fn generate_candidates_for_part(
    part: &PartV2,
    board: &BoardV2,
    search_radius_nm: i64,
    limit: usize,
) -> Vec<(PointNm, u8)> {
    let mut seen: BTreeSet<(i64, i64, u8)> = BTreeSet::new();
    let mut out: Vec<(PointNm, u8)> = Vec::new();
    let grid = board.grid_nm.max(1);

    let mut push = |pt: PointNm, z: u8| -> bool {
        if out.len() >= limit {
            return true;
        }
        if z >= 8 {
            return false;
        }
        if (part.legal_pose_mask & (1u8 << z)) == 0 {
            return false;
        }
        if (z & 4) != 0 && !part.allow_bottom_flip {
            return false;
        }
        let (Some(sx), Some(sy)) = (
            snap_to_grid_euclid(pt.x_nm, board.grid_origin.x_nm, grid),
            snap_to_grid_euclid(pt.y_nm, board.grid_origin.y_nm, grid),
        ) else {
            return false;
        };
        if seen.insert((sx, sy, z)) {
            out.push((PointNm { x_nm: sx, y_nm: sy }, z));
        }
        out.len() >= limit
    };

    // Order poses: proposed first, then same-side turns, then opposite-side turns
    let same_side_base = part.proposed_pose & 4;
    let mut poses = Vec::with_capacity(8);
    poses.push(part.proposed_pose & 7);
    for k in 0..4u8 {
        let z = same_side_base | k;
        if !poses.contains(&z) {
            poses.push(z);
        }
    }
    let flip_base = same_side_base ^ 4;
    for k in 0..4u8 {
        let z = flip_base | k;
        if !poses.contains(&z) {
            poses.push(z);
        }
    }

    // 1. In-place rotations & flips at proposed origin
    let mut full = false;
    for &z in &poses {
        if push(part.proposed_origin, z) {
            full = true;
            break;
        }
    }

    // 2. Target-pad-anchored rotations & flips (keep target pad at its proposed world point!)
    if !full {
        if let Some(pid) = &part.target_pad_id {
            if let Some(orig_pad) = find_pad_world(part, part.proposed_origin, part.proposed_pose, pid) {
                if let Some(lp) = part.pads.iter().find(|p| p.pad_id == *pid) {
                    for &z in &poses {
                        if let Some(rot_off) = world_pad(PointNm { x_nm: 0, y_nm: 0 }, lp.offset, z) {
                            let comp_origin = PointNm {
                                x_nm: orig_pad.x_nm.saturating_sub(rot_off.x_nm),
                                y_nm: orig_pad.y_nm.saturating_sub(rot_off.y_nm),
                            };
                            if push(comp_origin, z) {
                                full = true;
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Expanding grid rings around proposed origin (every integer step, zero parity skip)
    let max_rings = (search_radius_nm / grid).clamp(1, 24);
    let step_mult = if max_rings > 10 { 2 } else { 1 };
    let mut r = 1i64;
    while r <= max_rings && !full {
        let d = r * grid;
        let ring_pts = [
            (d, 0), (-d, 0), (0, d), (0, -d),
            (d, d), (-d, d), (d, -d), (-d, -d),
        ];
        for (dx, dy) in ring_pts {
            let p = PointNm {
                x_nm: part.proposed_origin.x_nm.saturating_add(dx),
                y_nm: part.proposed_origin.y_nm.saturating_add(dy),
            };
            for &z in &poses {
                if push(p, z) {
                    full = true;
                    break;
                }
            }
            if full {
                break;
            }
        }
        r += if r < 4 { 1 } else { step_mult };
    }

    out
}

fn candidate_cost(
    part: &PartV2,
    origin: PointNm,
    pose: u8,
    has_via: bool,
) -> i128 {
    // Weighted integer cost matching Paper 7 §4.4:
    // 4 * key_pad_reach + 1 * displacement + 250_000 * pose_change + 1_200_000 * via_added
    let disp = manhattan_i128(origin, part.proposed_origin);
    let reach = if let (Some(pid), Some(anchor)) = (&part.target_pad_id, part.target_anchor_pt) {
        find_pad_world(part, origin, pose, pid)
            .map(|wp| manhattan_i128(wp, anchor))
            .unwrap_or(100_000_000)
    } else {
        0
    };
    let pose_pen: i128 = if pose == part.proposed_pose { 0 } else { 250_000 };
    let via_pen: i128 = if has_via { 1_200_000 } else { 0 };
    4 * reach + disp + pose_pen + via_pen
}

/// Bounded rotation- & layer-aware hard legalization projector `C_PCB`.
/// Idempotent on already-legal inputs; always finishes with independent full-board verification.
pub fn project_pcb_layout(req: &LegalizeRequest) -> LegalizeResult {
    // 0. Input sanity checks
    if req.board.grid_nm <= 0 || req.board.part_clearance_nm < 0 || req.board.edge_clearance_nm < 0 {
        return LegalizeResult {
            status: LegalizeStatus::Unsupported("invalid non-positive grid or negative clearance".into()),
            placements: vec![],
            checks_used: 0,
            violations: vec!["invalid board rules".into()],
        };
    }
    let mut id_set = BTreeSet::new();
    for p in &req.parts {
        if !id_set.insert(p.id.as_str()) {
            return LegalizeResult {
                status: LegalizeStatus::Unsupported(format!("duplicate part id {}", p.id)),
                placements: vec![],
                checks_used: 0,
                violations: vec![format!("duplicate part id {}", p.id)],
            };
        }
        if p.legal_pose_mask == 0 {
            return LegalizeResult {
                status: LegalizeStatus::NoLegalPlacement,
                placements: vec![],
                checks_used: 0,
                violations: vec![format!("part {} has empty legal pose mask", p.id)],
            };
        }
    }

    // 1. Idempotency fast-path: verify proposed layout directly first
    let mut initial = Vec::with_capacity(req.parts.len());
    let mut init_ok = true;
    for p in &req.parts {
        let Some(wc) = transform_bounds(p.proposed_origin, p.local_courtyard, p.proposed_pose) else {
            init_ok = false;
            break;
        };
        let mask = part_layer_mask(p, p.proposed_pose);
        let need_via = !p.is_through_hole
            && p.target_anchor_layer != 0
            && (mask & p.target_anchor_layer) == 0;
        let via = if need_via && !p.locked {
            p.target_pad_id
                .as_deref()
                .and_then(|pid| find_pad_world(p, p.proposed_origin, p.proposed_pose, pid))
                .and_then(|wp| find_via_witness(wp, &req.board, &req.obstacles, &[], &p.id))
        } else {
            None
        };
        initial.push(LegalizedPose {
            id: p.id.clone(),
            origin: p.proposed_origin,
            pose: p.proposed_pose,
            world_courtyard: wc,
            layer_mask: mask,
            via_witness: via,
        });
    }
    if init_ok {
        let v = verify_pcb_layout(req, &initial);
        if v.is_empty() {
            return LegalizeResult {
                status: LegalizeStatus::Feasible,
                placements: initial,
                checks_used: 1,
                violations: vec![],
            };
        }
    }

    // 2. Lock all fixed parts first
    let mut placed: Vec<LegalizedPose> = Vec::with_capacity(req.parts.len());
    let mut movable_indices: Vec<usize> = Vec::new();
    for (idx, p) in req.parts.iter().enumerate() {
        if p.locked {
            let Some(wc) = transform_bounds(p.proposed_origin, p.local_courtyard, p.proposed_pose) else {
                return LegalizeResult {
                    status: LegalizeStatus::NoLegalPlacement,
                    placements: vec![],
                    checks_used: 1,
                    violations: vec![format!("locked part {} geometry overflow", p.id)],
                };
            };
            placed.push(LegalizedPose {
                id: p.id.clone(),
                origin: p.proposed_origin,
                pose: p.proposed_pose,
                world_courtyard: wc,
                layer_mask: part_layer_mask(p, p.proposed_pose),
                via_witness: None,
            });
        } else {
            movable_indices.push(idx);
        }
    }

    // Pre-generate & pre-filter statically valid candidates for each movable part (enables MRV ordering)
    let per_part_limit = req.max_candidates_per_part.max(16);
    let max_checks = req.max_total_checks.max(500);
    let mut checks_used = 1usize;

    let mut cand_lists: Vec<(usize, Vec<(PointNm, u8, BoundsNm, u8, i128)>)> = Vec::with_capacity(movable_indices.len());
    for &idx in &movable_indices {
        let part = &req.parts[idx];
        let raw = generate_candidates_for_part(part, &req.board, req.search_radius_nm, per_part_limit);
        let mut valid = Vec::new();
        for (orig, z) in raw {
            checks_used += 1;
            if checks_used > max_checks {
                return LegalizeResult {
                    status: LegalizeStatus::BudgetExceeded,
                    placements: vec![],
                    checks_used,
                    violations: vec!["candidate generation exceeded budget".into()],
                };
            }
            let Some(wc) = transform_bounds(orig, part.local_courtyard, z) else {
                continue;
            };
            if !box_fits_board(wc, &req.board) {
                continue;
            }
            let mask = part_layer_mask(part, z);
            if req.obstacles.iter().any(|o| (o.layer_mask & mask) != 0 && !separated(wc, o.bounds, req.board.part_clearance_nm)) {
                continue;
            }
            if placed.iter().any(|lp| (lp.layer_mask & mask) != 0 && !separated(wc, lp.world_courtyard, req.board.part_clearance_nm)) {
                continue;
            }
            // Check reach bound early
            if let (Some(pid), Some(anchor), Some(max_r)) =
                (&part.target_pad_id, part.target_anchor_pt, part.max_target_reach_nm)
            {
                let Some(wp) = find_pad_world(part, orig, z, pid) else {
                    continue;
                };
                let mr = i128::from(max_r);
                if dist_sq_i128(wp, anchor) > mr * mr {
                    continue;
                }
            }
            let need_via = !part.is_through_hole
                && part.target_anchor_layer != 0
                && (mask & part.target_anchor_layer) == 0;
            let cost = candidate_cost(part, orig, z, need_via);
            valid.push((orig, z, wc, mask, cost));
        }
        if valid.is_empty() {
            return LegalizeResult {
                status: LegalizeStatus::NoLegalPlacement,
                placements: vec![],
                checks_used,
                violations: vec![format!("part {} has 0 statically feasible slots", part.id)],
            };
        }
        valid.sort_by(|a, b| a.4.cmp(&b.4).then_with(|| a.1.cmp(&b.1)));
        cand_lists.push((idx, valid));
    }

    // MRV (fewest valid candidates first), tie-broken by larger courtyard area then stable part ID
    cand_lists.sort_by(|(ia, ca), (ib, cb)| {
        let area = |p: &PartV2| -> i128 {
            i128::from(p.local_courtyard.max_x_nm - p.local_courtyard.min_x_nm)
                * i128::from(p.local_courtyard.max_y_nm - p.local_courtyard.min_y_nm)
        };
        ca.len()
            .cmp(&cb.len())
            .then_with(|| area(&req.parts[*ib]).cmp(&area(&req.parts[*ia])))
            .then_with(|| req.parts[*ia].id.cmp(&req.parts[*ib].id))
    });

    // Bounded beam search (width W = 4) over ordered movable parts
    const BEAM_WIDTH: usize = 4;
    let mut beam: Vec<(i128, Vec<LegalizedPose>)> = vec![(0, placed)];

    for (part_idx, cands) in &cand_lists {
        let part = &req.parts[*part_idx];
        let mut next_beam: Vec<(i128, Vec<LegalizedPose>)> = Vec::new();

        for (acc_cost, cur_placed) in &beam {
            let mut accepted_for_parent = 0usize;
            for &(orig, z, wc, mask, cost) in cands {
                checks_used += 1;
                if checks_used > max_checks {
                    return LegalizeResult {
                        status: LegalizeStatus::BudgetExceeded,
                        placements: vec![],
                        checks_used,
                        violations: vec!["beam search exceeded budget".into()],
                    };
                }
                // Check against dynamically placed movable parts
                if cur_placed
                    .iter()
                    .any(|lp| (lp.layer_mask & mask) != 0 && !separated(wc, lp.world_courtyard, req.board.part_clearance_nm))
                {
                    continue;
                }
                // Cross-side via witness check
                let need_via = !part.is_through_hole
                    && part.target_anchor_layer != 0
                    && (mask & part.target_anchor_layer) == 0;
                let via_witness = if need_via {
                    let Some(pid) = part.target_pad_id.as_deref() else {
                        continue;
                    };
                    let Some(wp) = find_pad_world(part, orig, z, pid) else {
                        continue;
                    };
                    match find_via_witness(wp, &req.board, &req.obstacles, cur_placed, &part.id) {
                        Some(v) => Some(v),
                        None => continue,
                    }
                } else {
                    None
                };

                let mut next_vec = cur_placed.clone();
                next_vec.push(LegalizedPose {
                    id: part.id.clone(),
                    origin: orig,
                    pose: z,
                    world_courtyard: wc,
                    layer_mask: mask,
                    via_witness,
                });
                next_beam.push((acc_cost + cost, next_vec));
                accepted_for_parent += 1;
                if accepted_for_parent >= BEAM_WIDTH * 2 {
                    break;
                }
            }
        }

        if next_beam.is_empty() {
            return LegalizeResult {
                status: LegalizeStatus::NoLegalPlacement,
                placements: vec![],
                checks_used,
                violations: vec![format!("no conflict-free placement for {}", part.id)],
            };
        }
        next_beam.sort_by(|a, b| a.0.cmp(&b.0));
        next_beam.truncate(BEAM_WIDTH);
        beam = next_beam;
    }

    // Independent full-board verification over surviving beam candidates
    let mut last_violations = Vec::new();
    for (_, mut cand_layout) in beam {
        // Restore canonical request part order
        let order_map: BTreeMap<&str, usize> = req
            .parts
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.as_str(), i))
            .collect();
        cand_layout.sort_by_key(|p| order_map.get(p.id.as_str()).copied().unwrap_or(usize::MAX));
        let violations = verify_pcb_layout(req, &cand_layout);
        if violations.is_empty() {
            return LegalizeResult {
                status: LegalizeStatus::Feasible,
                placements: cand_layout,
                checks_used,
                violations: vec![],
            };
        }
        last_violations = violations;
    }

    LegalizeResult {
        status: LegalizeStatus::NoLegalPlacement,
        placements: vec![],
        checks_used,
        violations: last_violations,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect_board(w_mm: i64, h_mm: i64) -> BoardV2 {
        BoardV2 {
            outer_polygon: vec![],
            holes: vec![],
            usable_rect: BoundsNm {
                min_x_nm: 0,
                min_y_nm: 0,
                max_x_nm: w_mm * 1_000_000,
                max_y_nm: h_mm * 1_000_000,
            },
            edge_clearance_nm: 300_000,
            part_clearance_nm: 300_000,
            via_radius_nm: 225_000,
            via_clearance_nm: 150_000,
            grid_origin: PointNm { x_nm: 0, y_nm: 0 },
            grid_nm: 100_000,
        }
    }

    fn cap_0402(id: &str, x_nm: i64, y_nm: i64, pose: u8, anchor: PointNm, allow_flip: bool) -> PartV2 {
        PartV2 {
            id: id.into(),
            proposed_origin: PointNm { x_nm, y_nm },
            proposed_pose: pose,
            legal_pose_mask: if allow_flip { 0xFF } else { 0x0F },
            locked: false,
            is_through_hole: false,
            // Horizontal 1.4mm x 0.7mm courtyard (pad1 at -0.5mm, pad2 at +0.5mm)
            local_courtyard: BoundsNm {
                min_x_nm: -700_000,
                min_y_nm: -350_000,
                max_x_nm: 700_000,
                max_y_nm: 350_000,
            },
            pads: vec![
                LocalPad {
                    pad_id: "1".into(),
                    net: "VDD".into(),
                    offset: PointNm { x_nm: -500_000, y_nm: 0 },
                    is_through_hole: false,
                },
                LocalPad {
                    pad_id: "2".into(),
                    net: "GND".into(),
                    offset: PointNm { x_nm: 500_000, y_nm: 0 },
                    is_through_hole: false,
                },
            ],
            target_pad_id: Some("1".into()),
            target_anchor_pt: Some(anchor),
            target_anchor_layer: LAYER_TOP,
            max_target_reach_nm: Some(4_000_000),
            allow_bottom_flip: allow_flip,
        }
    }

    #[test]
    fn world_pad_golden_mirror_then_rotate_and_group_composition() {
        // Paper 7 §4.4 exact golden check: offset (2, 1) with z=5 (mirror X -> (-2,1), then 90° CCW -> (-1,-2))
        let o = PointNm { x_nm: 0, y_nm: 0 };
        let d = PointNm { x_nm: 2, y_nm: 1 };
        assert_eq!(world_pad(o, d, 5), Some(PointNm { x_nm: -1, y_nm: -2 }));

        // Verify dihedral composition A_{z1} * A_{z2} == A_{z1.compose(z2)} for all 64 pairs
        for z1 in 0..8u8 {
            for z2 in 0..8u8 {
                let p1 = world_pad(o, d, z2).unwrap();
                let seq = world_pad(o, p1, z1).unwrap();
                let comp = PoseToken(z1).compose(PoseToken(z2)).unwrap();
                let direct = world_pad(o, d, comp.0).unwrap();
                assert_eq!(seq, direct, "composition mismatch for z1={} z2={}", z1, z2);
            }
        }
        // Invalid pose and out-of-range coordinate rejection
        assert_eq!(world_pad(o, d, 8), None);
        assert_eq!(
            world_pad(PointNm { x_nm: MAX_COORD_NM + 1, y_nm: 0 }, d, 0),
            None
        );
    }

    #[test]
    fn gap_boundary_exact_vs_1nm_violation_and_negative_grid_snap() {
        let a = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 1_000_000, max_y_nm: 1_000_000 };
        let b_exact = BoundsNm { min_x_nm: 1_300_000, min_y_nm: 0, max_x_nm: 2_300_000, max_y_nm: 1_000_000 };
        let b_short = BoundsNm { min_x_nm: 1_299_999, min_y_nm: 0, max_x_nm: 2_299_999, max_y_nm: 1_000_000 };
        assert!(separated(a, b_exact, 300_000));
        assert!(!separated(a, b_short, 300_000));

        // Negative coordinate Euclidean snap (no truncation-toward-zero bias)
        assert_eq!(snap_to_grid_euclid(-149_000, 0, 100_000), Some(-100_000));
        assert_eq!(snap_to_grid_euclid(-151_000, 0, 100_000), Some(-200_000));
    }

    #[test]
    fn concave_u_notch_and_interior_hole_reject_illegal_box() {
        // U-shaped board: 10x10 mm with a deep notch cut into top middle (x in [3,7], y in [4,10])
        let u_board = vec![
            PointNm { x_nm: 0, y_nm: 0 },
            PointNm { x_nm: 10_000_000, y_nm: 0 },
            PointNm { x_nm: 10_000_000, y_nm: 10_000_000 },
            PointNm { x_nm: 7_000_000, y_nm: 10_000_000 },
            PointNm { x_nm: 7_000_000, y_nm: 4_000_000 },
            PointNm { x_nm: 3_000_000, y_nm: 4_000_000 },
            PointNm { x_nm: 3_000_000, y_nm: 10_000_000 },
            PointNm { x_nm: 0, y_nm: 10_000_000 },
        ];
        // A wide box spanning across the notch (corners inside left & right arms at y=6..8, x=1..9)
        let spanning = BoundsNm {
            min_x_nm: 1_000_000,
            min_y_nm: 6_000_000,
            max_x_nm: 9_000_000,
            max_y_nm: 8_000_000,
        };
        assert!(!box_inside_board_polygon(spanning, &u_board, &[]));

        // A box cleanly inside the bottom bar (x=1..9, y=1..3) must pass
        let safe_bottom = BoundsNm {
            min_x_nm: 1_000_000,
            min_y_nm: 1_000_000,
            max_x_nm: 9_000_000,
            max_y_nm: 3_000_000,
        };
        assert!(box_inside_board_polygon(safe_bottom, &u_board, &[]));

        // Box enclosing an interior mounting hole completely must be rejected
        let hole = vec![
            PointNm { x_nm: 4_500_000, y_nm: 1_500_000 },
            PointNm { x_nm: 5_500_000, y_nm: 1_500_000 },
            PointNm { x_nm: 5_500_000, y_nm: 2_500_000 },
            PointNm { x_nm: 4_500_000, y_nm: 2_500_000 },
        ];
        assert!(!box_inside_board_polygon(safe_bottom, &u_board, &[hole]));
    }

    #[test]
    fn projector_prefers_inplace_90deg_rotation_over_pushing_decoupling_cap_away() {
        let board = rect_board(20, 20);
        let anchor = PointNm { x_nm: 10_000_000, y_nm: 10_000_000 };
        // Two walls leave a narrow vertical 1.4mm-wide corridor (x in [9.3mm, 10.7mm]) around (10mm, 11.2mm):
        // A horizontal 0402 (1.4mm wide + 0.3mm clearance each side = 2.0mm) collides,
        // while rotating in-place 90° (0.7mm wide + 0.3mm clearance each side = 1.3mm <= 1.4mm) fits tightly!
        let req = LegalizeRequest {
            board,
            obstacles: vec![
                FixedObstacleV2 {
                    id: "wall_left".into(),
                    bounds: BoundsNm { min_x_nm: 6_000_000, min_y_nm: 9_500_000, max_x_nm: 9_300_000, max_y_nm: 15_000_000 },
                    layer_mask: LAYER_TOP,
                    blocks_via: true,
                },
                FixedObstacleV2 {
                    id: "wall_right".into(),
                    bounds: BoundsNm { min_x_nm: 10_700_000, min_y_nm: 9_500_000, max_x_nm: 14_000_000, max_y_nm: 15_000_000 },
                    layer_mask: LAYER_TOP,
                    blocks_via: true,
                },
            ],
            parts: vec![cap_0402("C1", 10_000_000, 11_200_000, 0, anchor, false)],
            flow_chains: vec![],
            diff_pairs: vec![],
            search_radius_nm: 3_000_000,
            max_candidates_per_part: 128,
            max_total_checks: 50_000,
        };
        let res = project_pcb_layout(&req);
        assert_eq!(res.status, LegalizeStatus::Feasible, "violations: {:?}", res.violations);
        let c1 = &res.placements[0];
        assert!(c1.pose == 1 || c1.pose == 3, "expected 90°/270° vertical turn, got pose {}", c1.pose);
        assert_eq!(c1.origin.x_nm, 10_000_000, "should stay in corridor center rather than being pushed out");
        // Verify idempotency: running projector again on legal output returns identical layout in 1 check
        let mut req2 = req.clone();
        req2.parts[0].proposed_origin = c1.origin;
        req2.parts[0].proposed_pose = c1.pose;
        let res2 = project_pcb_layout(&req2);
        assert_eq!(res2.status, LegalizeStatus::Feasible);
        assert_eq!(res2.checks_used, 1);
        assert_eq!(res2.placements[0], *c1);
    }

    #[test]
    fn bottom_flip_requires_real_via_witness_and_blocks_through_hole_collisions() {
        let board = rect_board(20, 20);
        let anchor = PointNm { x_nm: 10_000_000, y_nm: 10_000_000 };
        // Top is completely blocked over (10, 10), bottom is free -> flip to Bottom succeeds with via witness!
        let req_flip_ok = LegalizeRequest {
            board: board.clone(),
            obstacles: vec![FixedObstacleV2 {
                id: "top_ic_body".into(),
                bounds: BoundsNm { min_x_nm: 8_000_000, min_y_nm: 8_000_000, max_x_nm: 12_000_000, max_y_nm: 12_000_000 },
                layer_mask: LAYER_TOP,
                blocks_via: false,
            }],
            parts: vec![cap_0402("C_BOT", 10_000_000, 10_000_000, 0, anchor, true)],
            flow_chains: vec![],
            diff_pairs: vec![],
            search_radius_nm: 1_000_000,
            max_candidates_per_part: 64,
            max_total_checks: 20_000,
        };
        let res_ok = project_pcb_layout(&req_flip_ok);
        assert_eq!(res_ok.status, LegalizeStatus::Feasible);
        assert!((res_ok.placements[0].pose & 4) != 0, "must flip to bottom side");
        assert!(res_ok.placements[0].via_witness.is_some(), "must carry verified via witness");

        // Now make the obstacle THROUGH-HOLE + via-blocking covering the whole search zone -> must reject!
        let req_blocked = LegalizeRequest {
            board,
            obstacles: vec![FixedObstacleV2 {
                id: "tht_shield".into(),
                bounds: BoundsNm { min_x_nm: 5_000_000, min_y_nm: 5_000_000, max_x_nm: 15_000_000, max_y_nm: 15_000_000 },
                layer_mask: LAYER_THROUGH,
                blocks_via: true,
            }],
            parts: vec![cap_0402("C_FAIL", 10_000_000, 10_000_000, 0, anchor, true)],
            flow_chains: vec![],
            diff_pairs: vec![],
            search_radius_nm: 1_000_000,
            max_candidates_per_part: 64,
            max_total_checks: 20_000,
        };
        let res_fail = project_pcb_layout(&req_blocked);
        assert_eq!(res_fail.status, LegalizeStatus::NoLegalPlacement);
    }

    #[test]
    fn verify_pcb_layout_catches_via_witness_collision_with_later_part_and_other_via() {
        let board = rect_board(20, 20);
        let anchor = PointNm { x_nm: 10_000_000, y_nm: 10_000_000 };
        let p1 = cap_0402("C_BOT1", 10_000_000, 10_000_000, 4, anchor, true);
        let p2 = cap_0402("C_BOT2", 12_000_000, 10_000_000, 4, anchor, true);
        let req = LegalizeRequest {
            board,
            obstacles: vec![],
            parts: vec![p1.clone(), p2.clone()],
            flow_chains: vec![],
            diff_pairs: vec![],
            search_radius_nm: 1_000_000,
            max_candidates_per_part: 16,
            max_total_checks: 5_000,
        };
        // Both parts claim the exact same via witness at (11mm, 10mm) -> verify MUST catch pairwise via collision!
        let o1 = PointNm { x_nm: 10_000_000, y_nm: 10_000_000 };
        let o2 = PointNm { x_nm: 12_000_000, y_nm: 10_000_000 };
        let pl1 = LegalizedPose {
            id: "C_BOT1".into(),
            origin: o1,
            pose: 4,
            world_courtyard: transform_bounds(o1, p1.local_courtyard, 4).unwrap(),
            layer_mask: LAYER_BOTTOM,
            via_witness: Some(PointNm { x_nm: 11_000_000, y_nm: 10_000_000 }),
        };
        let pl2 = LegalizedPose {
            id: "C_BOT2".into(),
            origin: o2,
            pose: 4,
            world_courtyard: transform_bounds(o2, p2.local_courtyard, 4).unwrap(),
            layer_mask: LAYER_BOTTOM,
            via_witness: Some(PointNm { x_nm: 11_000_000, y_nm: 10_000_000 }),
        };
        let viols = verify_pcb_layout(&req, &[pl1, pl2]);
        assert!(
            viols.iter().any(|v| v.contains("via witnesses of C_BOT1 and C_BOT2 collide")),
            "expected pairwise via-witness collision violation, got {:?}",
            viols
        );

        // Part 1 via lands directly under Part 2's courtyard -> verify MUST catch part-vs-via collision!
        let pl1_hit = LegalizedPose {
            id: "C_BOT1".into(),
            origin: o1,
            pose: 4,
            world_courtyard: transform_bounds(o1, p1.local_courtyard, 4).unwrap(),
            layer_mask: LAYER_BOTTOM,
            via_witness: Some(PointNm { x_nm: 12_000_000, y_nm: 10_000_000 }),
        };
        let pl2_ok = LegalizedPose {
            id: "C_BOT2".into(),
            origin: o2,
            pose: 4,
            world_courtyard: transform_bounds(o2, p2.local_courtyard, 4).unwrap(),
            layer_mask: LAYER_BOTTOM,
            via_witness: Some(PointNm { x_nm: 14_000_000, y_nm: 10_000_000 }),
        };
        let viols2 = verify_pcb_layout(&req, &[pl1_hit, pl2_ok]);
        assert!(
            viols2.iter().any(|v| v.contains("via witness collides with final placed part C_BOT2")),
            "expected via-vs-later-part collision violation, got {:?}",
            viols2
        );
    }

    #[test]
    fn wave4_s3_shewchuk_audit_counterexamples_in_box_inside_board_polygon_and_world_pad() {
        // 1. i64::MIN guard in world_pad must return None instead of panicking on i64::abs()
        assert_eq!(
            world_pad(
                PointNm { x_nm: i64::MIN, y_nm: 0 },
                PointNm { x_nm: 0, y_nm: 0 },
                0
            ),
            None
        );

        let outer = vec![
            PointNm { x_nm: 0, y_nm: 0 },
            PointNm { x_nm: 100, y_nm: 0 },
            PointNm { x_nm: 100, y_nm: 100 },
            PointNm { x_nm: 0, y_nm: 100 },
        ];
        // 2. Hole-chord counterexample: hole [10,12]x[10,20] sits flush inside box [10,20]x[10,20];
        // none of the hole vertices are strictly inside box, box center (15,15) is outside hole,
        // and no edges properly cross -- yet box covers the entire hole! Must be REJECTED.
        let hole_flush = vec![
            PointNm { x_nm: 10, y_nm: 10 },
            PointNm { x_nm: 12, y_nm: 10 },
            PointNm { x_nm: 12, y_nm: 20 },
            PointNm { x_nm: 10, y_nm: 20 },
        ];
        assert!(
            !box_inside_board_polygon(
                BoundsNm { min_x_nm: 10, min_y_nm: 10, max_x_nm: 20, max_y_nm: 20 },
                &outer,
                &[hole_flush.clone()]
            ),
            "flush-edge hole overlap MUST be rejected"
        );
        // Touching the hole purely from the outside along x=12 is legal!
        assert!(
            box_inside_board_polygon(
                BoundsNm { min_x_nm: 12, min_y_nm: 10, max_x_nm: 20, max_y_nm: 20 },
                &outer,
                &[hole_flush]
            ),
            "external boundary-touching box should remain legal"
        );

        // 3. Diagonal hole edge passing through opposite corners of box [10,20]x[10,20]
        let hole_diag = vec![
            PointNm { x_nm: 5, y_nm: 5 },
            PointNm { x_nm: 20, y_nm: 20 },
            PointNm { x_nm: 5, y_nm: 20 },
        ];
        assert!(
            !box_inside_board_polygon(
                BoundsNm { min_x_nm: 10, min_y_nm: 10, max_x_nm: 20, max_y_nm: 20 },
                &outer,
                &[hole_diag]
            ),
            "diagonal hole edge bisecting box MUST be rejected"
        );

        // 4. Odd-width 1nm box [10,11]x[10,11] vs triangular hole covering upper-right half (y > 20 - x):
        // integer-truncated center (10,10) would be outside, while exact 2x center (21,21) is inside/cut!
        let hole_odd = vec![
            PointNm { x_nm: 10, y_nm: 10 },
            PointNm { x_nm: 11, y_nm: 10 },
            PointNm { x_nm: 11, y_nm: 11 },
            PointNm { x_nm: 10, y_nm: 11 },
        ];
        assert!(
            !box_inside_board_polygon(
                BoundsNm { min_x_nm: 10, min_y_nm: 10, max_x_nm: 11, max_y_nm: 11 },
                &outer,
                &[hole_odd]
            ),
            "1nm odd-width box matching hole MUST be rejected via 2x center"
        );
    }
}
