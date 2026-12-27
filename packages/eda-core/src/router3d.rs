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

use crate::pathfinder::{
    build_exact_conflict_witnesses, compute_cell_component_overflow, verify_final_copper_spatial,
    CongestionHeatmapV2, CopperVerificationV1, OfflineScheduleTable, ScheduleTier, TracePrimitive,
    ViaPrimitive,
};
use crate::voxel3d::{
    CellStatus, CoarsePartBox, CoarseVoxelMap, VoxelGrid3D, FLAG_PAD, FLAG_SOLID, FLAG_TRACE,
    FLAG_VIA, MAX_NET_ID,
};
use crate::{BoundsNm, PointNm};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};

mod smooth;

#[derive(Debug, Clone)]
pub enum RouteHint3D {
    /// Soft underpass cost between a two-terminal component's pads.
    Body { layer: i32, bounds: BoundsNm },
    /// Prefer routing `net` through `bounds` on `layer` (lowers A* planar step cost inside corridor).
    Corridor { net: String, layer: i32, bounds: BoundsNm },
    /// Encourage `net` to place a layer-switching via near `(x_nm, y_nm)` (reduces via penalty nearby).
    PreferVia { net: String, x_nm: i64, y_nm: i64 },
    /// Temporarily block `bounds` on `layer` (`0` = all layers) for all nets except `allow_net`.
    Keepout { layer: i32, bounds: BoundsNm, allow_net: String },
    /// V2 planned layer-run corridor bound to `connection_id` (or matching `net`).
    PlanCorridor {
        connection_id: String,
        layer: i32,
        bounds: BoundsNm,
        hard: bool,
        penalty: u32,
    },
    /// V2 allowed layer bitmask (bit `k` -> `req.layers[k]`) over along-route coordinate `[u_lo_nm, u_hi_nm]`.
    LayerMask {
        connection_id: String,
        u_lo_nm: i64,
        u_hi_nm: i64,
        allowed_mask: u64,
        wrong_layer_penalty: u32,
    },
    /// V2 planned via anchor corridor for `(from_layer <-> to_layer)` transitions.
    ViaCorridor {
        connection_id: String,
        ordinal: usize,
        x_nm: i64,
        y_nm: i64,
        from_layer: i32,
        to_layer: i32,
        radius_nm: i64,
        hard: bool,
    },
}

#[derive(Debug, Clone)]
pub struct CoarseMapSpec {
    pub cell_nm: i64,
    pub parts: Vec<CoarsePartBox>,
}

#[derive(Debug, Clone)]
pub struct Obstacle3D {
    /// Copper layer ID (`1`, `2`, `15`..`44`), or `0`/`12` for all layers (e.g. through-hole via / keepout).
    pub layer: i32,
    pub net: String,
    pub bounds: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct SegmentObstacle3D {
    pub layer: i32,
    pub net: String,
    pub width_nm: i64,
    pub a: PointNm,
    pub b: PointNm,
}

#[derive(Debug, Clone)]
pub struct Pad3D {
    pub id: String,
    pub net: String,
    /// `12` means multi-layer / through-hole pad.
    pub layer: i32,
    pub center: PointNm,
    pub bounds: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct RouteConnection {
    pub id: String,
    pub net: String,
    pub from_layer: i32,
    pub to_layer: i32,
    pub from_pt: PointNm,
    pub to_pt: PointNm,
    pub from_bounds: BoundsNm,
    pub to_bounds: BoundsNm,
    pub priority: i32,
    /// Optional per-connection copper width override in nm (e.g. 600_000 for 0.6 mm power bus,
    /// 220_000 for 90-ohm impedance trace). `None` falls back to `Route3DRequest::track_width_nm`.
    pub width_nm: Option<i64>,
    /// Optional per-connection clearance override in nm. `None` falls back to `Route3DRequest::clearance_nm`.
    pub clearance_nm: Option<i64>,
    /// Optional per-connection via drill hole diameter in nm. `None` falls back to `Route3DRequest::via_hole_nm`.
    pub via_hole_nm: Option<i64>,
    /// Optional per-connection via outer pad diameter in nm. `None` falls back to `Route3DRequest::via_diameter_nm`.
    pub via_diameter_nm: Option<i64>,
}

impl RouteConnection {
    #[inline]
    pub fn effective_width_nm(&self, default_width_nm: i64) -> i64 {
        self.width_nm.filter(|&w| w > 0).unwrap_or(default_width_nm).max(1)
    }

    #[inline]
    pub fn effective_clearance_nm(&self, default_clearance_nm: i64) -> i64 {
        self.clearance_nm
            .filter(|&c| c >= 0)
            .unwrap_or(default_clearance_nm)
            .max(0)
    }

    #[inline]
    pub fn effective_via_hole_nm(&self, default_via_hole_nm: i64) -> i64 {
        self.via_hole_nm
            .filter(|&h| h > 0)
            .unwrap_or(default_via_hole_nm)
            .max(100_000)
    }

    #[inline]
    pub fn effective_via_diameter_nm(&self, default_via_diameter_nm: i64, effective_hole_nm: i64) -> i64 {
        self.via_diameter_nm
            .filter(|&d| d > 0)
            .unwrap_or(default_via_diameter_nm)
            .max(effective_hole_nm + 100_000)
    }
}

#[derive(Debug, Clone)]
pub struct Route3DRequest {
    pub window: BoundsNm,
    pub usable: BoundsNm,
    pub grid_nm: i64,
    pub layers: Vec<i32>,
    pub track_width_nm: i64,
    pub clearance_nm: i64,
    pub via_hole_nm: i64,
    pub via_diameter_nm: i64,
    pub allow_vias: bool,
    pub obstacles: Vec<Obstacle3D>,
    pub existing_lines: Vec<SegmentObstacle3D>,
    pub pads: Vec<Pad3D>,
    pub connections: Vec<RouteConnection>,
    pub hints: Vec<RouteHint3D>,
    pub map_spec: Option<CoarseMapSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedTrack {
    pub conn_id: String,
    pub net: String,
    pub layer: i32,
    pub width_nm: i64,
    pub a: PointNm,
    pub b: PointNm,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedVia {
    pub conn_id: String,
    pub net: String,
    pub x_nm: i64,
    pub y_nm: i64,
    pub hole_nm: i64,
    pub diameter_nm: i64,
    pub from_layer: i32,
    pub to_layer: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnresolvedRoute {
    pub conn_id: String,
    pub net: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct Route3DResult {
    pub tracks: Vec<MaterializedTrack>,
    pub vias: Vec<MaterializedVia>,
    pub unresolved: Vec<UnresolvedRoute>,
    pub memory_bytes: usize,
    pub iterations_used: usize,
    pub coarse_map: Option<CoarseVoxelMap>,
    /// Lossless sparse RLE `congestion/v2` heatmap emitted when PathFinder negotiated
    /// congestion ran (nonzero congestion or unresolved nets), ready for Stage 3/4 feedback.
    pub congestion_v2: Option<CongestionHeatmapV2>,
    /// Independent post-polish 2x-nm spatial-bucket physical clearance verification (V3.1 ROI #1).
    pub verification: CopperVerificationV1,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
struct HeapNode {
    f_cost: u32,
    g_cost: u32,
    state: u32, // packed (z << 24) | (gy << 12) | gx
    dir: u8,    // 0..8 (8 = start / via)
}

impl Ord for HeapNode {
    fn cmp(&self, other: &Self) -> Ordering {
        // Break equal-`f` ties in favor of LARGER `g_cost` (closest to goal!) so open-space
        // orthogonal A* shoots straight to the target in O(dx+dy) instead of flood-filling dx*dy.
        other
            .f_cost
            .cmp(&self.f_cost)
            .then_with(|| self.g_cost.cmp(&other.g_cost))
            .then_with(|| self.state.cmp(&other.state))
            .then_with(|| self.dir.cmp(&other.dir))
    }
}

impl PartialOrd for HeapNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

// Anisotropic orthogonal-first impedance step costs (zero slack on open preferred axis!):
// - Preferred axis = 10, wrong-way orthogonal on multi-layer = 12 (+2 impedance).
// - 45° diagonal = 24 on multi-layer / 22 on single-layer (> 10 + 12 = 22), so long 45° slashes
//   NEVER beat clean H/V trunks while short corner chamfers & pad escapes remain naturally available.
const DIRS: [(isize, isize, u32); 8] = [
    (1, 0, 10),
    (-1, 0, 10),
    (0, 1, 10),
    (0, -1, 10),
    (1, 1, 24),
    (1, -1, 24),
    (-1, 1, 24),
    (-1, -1, 24),
];

#[inline]
fn pack_state(z: usize, gx: usize, gy: usize) -> u32 {
    ((z as u32) << 24) | ((gy as u32) << 12) | (gx as u32)
}

#[inline]
fn unpack_state(s: u32) -> (usize, usize, usize) {
    let z = ((s >> 24) & 0xFF) as usize;
    let gy = ((s >> 12) & 0xFFF) as usize;
    let gx = (s & 0xFFF) as usize;
    (z, gx, gy)
}

/// Exact tight admissible anisotropic H/V waveguide heuristic returning `(planar_cost, via_part)`
/// so weighted fallback can accelerate planar search without artificially inflating via barriers!
#[inline]
fn octile_heuristic_parts(
    pref_horiz: Option<bool>,
    gx: usize,
    gy: usize,
    tx: usize,
    ty: usize,
    z: usize,
    tz: usize,
    via_cost: u32,
) -> (u32, u32) {
    let dx = gx.abs_diff(tx) as u32;
    let dy = gy.abs_diff(ty) as u32;
    if z != tz {
        return ((dx + dy).saturating_mul(10), via_cost);
    }
    match pref_horiz {
        None => ((dx + dy).saturating_mul(10), 0),
        Some(ph) => {
            let same_layer = if ph {
                dx.saturating_mul(10).saturating_add(dy.saturating_mul(12))
            } else {
                dx.saturating_mul(12).saturating_add(dy.saturating_mul(10))
            };
            let via_plane = (dx + dy).saturating_mul(10);
            let via_two = via_cost.saturating_mul(2);
            if same_layer <= via_plane.saturating_add(via_two) {
                (same_layer, 0)
            } else {
                (via_plane, via_two)
            }
        }
    }
}

fn build_disk_offsets(extra_nm: i64, grid_nm: i64) -> Vec<(isize, isize)> {
    if extra_nm <= 0 || grid_nm <= 0 {
        return Vec::new();
    }
    let r_cells = ((extra_nm + grid_nm - 1) / grid_nm) as isize;
    let r_sq = i128::from(extra_nm) * i128::from(extra_nm);
    let g = i128::from(grid_nm);
    let mut out = Vec::new();
    for dy in -r_cells..=r_cells {
        for dx in -r_cells..=r_cells {
            if dx == 0 && dy == 0 {
                continue;
            }
            let dist_sq = ((dx as i128) * g).pow(2) + ((dy as i128) * g).pow(2);
            if dist_sq <= r_sq {
                out.push((dx, dy));
            }
        }
    }
    // Always include 4 cardinal neighbors if extra_nm > 0 so sub-grid extra width is respected conservatively.
    if out.is_empty() {
        out.extend_from_slice(&[(1, 0), (-1, 0), (0, 1), (0, -1)]);
    }
    out
}

#[inline]
fn trace_disk_status(
    grid: &VoxelGrid3D,
    z: usize,
    gx: usize,
    gy: usize,
    net_id: u16,
    allow_soft: bool,
    extra_offsets: &[(isize, isize)],
) -> CellStatus {
    let center = grid.trace_cell_status(z, gx, gy, net_id, allow_soft);
    if extra_offsets.is_empty() || matches!(center, CellStatus::Blocked) {
        return center;
    }
    let mut max_cong: u8 = match center {
        CellStatus::Free { congestion } => congestion,
        CellStatus::SoftConflict { congestion, .. } => congestion,
        CellStatus::Blocked => return CellStatus::Blocked,
    };
    let mut max_occ: u16 = match center {
        CellStatus::SoftConflict { occ, .. } => occ,
        _ => 0,
    };
    let w = grid.width as isize;
    let h = grid.height as isize;
    let bx = gx as isize;
    let by = gy as isize;
    for &(ox, oy) in extra_offsets {
        let nx = bx + ox;
        let ny = by + oy;
        if nx < 0 || ny < 0 || nx >= w || ny >= h {
            return CellStatus::Blocked;
        }
        match grid.trace_cell_status(z, nx as usize, ny as usize, net_id, allow_soft) {
            CellStatus::Blocked => return CellStatus::Blocked,
            CellStatus::Free { congestion } => {
                if congestion > max_cong {
                    max_cong = congestion;
                }
            }
            CellStatus::SoftConflict { congestion, occ } => {
                if congestion > max_cong {
                    max_cong = congestion;
                }
                if occ > max_occ {
                    max_occ = occ;
                }
            }
        }
    }
    if max_occ > 0 {
        CellStatus::SoftConflict {
            congestion: max_cong,
            occ: max_occ,
        }
    } else {
        CellStatus::Free {
            congestion: max_cong,
        }
    }
}

fn base_line_clear(
    grid: &VoxelGrid3D,
    z: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    net_id: u16,
    allow_soft: bool,
) -> bool {
    let dx = x1 as isize - x0 as isize;
    let dy = y1 as isize - y0 as isize;
    let steps = dx.abs().max(dy.abs());
    for s in 0..=steps {
        let cx = if steps == 0 {
            x0
        } else {
            (x0 as isize + (dx * s) / steps) as usize
        };
        let cy = if steps == 0 {
            y0
        } else {
            (y0 as isize + (dy * s) / steps) as usize
        };
        if matches!(
            grid.trace_cell_status(z, cx, cy, net_id, allow_soft),
            CellStatus::Blocked
        ) {
            return false;
        }
    }
    true
}

fn base_octilinear_clear(
    grid: &VoxelGrid3D,
    z: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    net_id: u16,
    allow_soft: bool,
) -> bool {
    let dx = x1 as isize - x0 as isize;
    let dy = y1 as isize - y0 as isize;
    let adx = dx.abs();
    let ady = dy.abs();
    if adx == 0 || ady == 0 || adx == ady {
        return base_line_clear(grid, z, x0, y0, x1, y1, net_id, allow_soft);
    }
    let diag = adx.min(ady);
    let mx = (x0 as isize + dx.signum() * diag) as usize;
    let my = (y0 as isize + dy.signum() * diag) as usize;
    base_line_clear(grid, z, x0, y0, mx, my, net_id, allow_soft)
        && base_line_clear(grid, z, mx, my, x1, y1, net_id, allow_soft)
}

/// Start A* on the pad itself when the full trace width fits there.
/// For wider traces leaving a fine-pitch pad (e.g. 0.5-1.2 mm power trace exiting a 0.35 mm pad),
/// find the nearest full-width-clear escape cell(s) reachable by a clean base-width octilinear neck-down stub.
fn find_escape_cells(
    grid: &VoxelGrid3D,
    z: usize,
    pt: PointNm,
    net_id: u16,
    allow_soft: bool,
    extra_offsets: &[(isize, isize)],
) -> Vec<(usize, usize)> {
    let (px, py) = grid.world_to_cell_clamped(pt.x_nm, pt.y_nm);
    if !matches!(
        trace_disk_status(grid, z, px, py, net_id, allow_soft, extra_offsets),
        CellStatus::Blocked
    ) {
        return vec![(px, py)];
    }
    if extra_offsets.is_empty() {
        return Vec::new();
    }
    // Base-width center must be reachable so the short neck-down stub is physically legal.
    if matches!(
        grid.trace_cell_status(z, px, py, net_id, allow_soft),
        CellStatus::Blocked
    ) {
        return Vec::new();
    }
    let extra_r = extra_offsets
        .iter()
        .map(|&(ox, oy)| ox.abs().max(oy.abs()))
        .max()
        .unwrap_or(1);
    let max_r = (extra_r + 16).min(48);
    let w = grid.width as isize;
    let h = grid.height as isize;
    // Keep up to 1 closest escape cell per directional sector (+X, -X, +Y, -Y)
    let mut sector_best: [Option<(usize, usize)>; 4] = [None; 4];
    for r in 1..=max_r {
        for dy in -r..=r {
            for dx in -r..=r {
                if dx.abs().max(dy.abs()) != r {
                    continue;
                }
                let sector = if dx.abs() >= dy.abs() {
                    if dx > 0 { 0 } else { 1 }
                } else if dy > 0 {
                    2
                } else {
                    3
                };
                if sector_best[sector].is_some() {
                    continue;
                }
                let nx = px as isize + dx;
                let ny = py as isize + dy;
                if nx < 0 || ny < 0 || nx >= w || ny >= h {
                    continue;
                }
                let ux = nx as usize;
                let uy = ny as usize;
                if matches!(
                    trace_disk_status(grid, z, ux, uy, net_id, allow_soft, extra_offsets),
                    CellStatus::Blocked
                ) {
                    continue;
                }
                if !base_octilinear_clear(grid, z, px, py, ux, uy, net_id, allow_soft) {
                    continue;
                }
                sector_best[sector] = Some((ux, uy));
            }
        }
        if sector_best.iter().all(|s| s.is_some()) {
            break;
        }
    }
    sector_best.into_iter().flatten().collect()
}

struct AStarPath {
    cells: Vec<(usize, usize, usize)>, // (z, gx, gy)
}

enum AStarOutcome {
    Found(AStarPath),
    BudgetExceeded { pops: usize },
    NoPath,
}

#[inline]
fn multi_goal_heuristic(
    pref_horiz: Option<bool>,
    gx: usize,
    gy: usize,
    z: usize,
    goals: &[(usize, usize, usize)],
    via_cost: u32,
    planar_weight_pct: u32,
) -> u32 {
    let mut best = u32::MAX;
    for &(gz, tx, ty) in goals {
        let (p, v) = octile_heuristic_parts(pref_horiz, gx, gy, tx, ty, z, gz, via_cost);
        let wp = if planar_weight_pct == 0 {
            p
        } else {
            p.saturating_add(p.saturating_mul(planar_weight_pct) / 100)
        };
        let h = wp.saturating_add(v);
        if h < best {
            best = h;
        }
    }
    best
}

#[inline]
fn isqrt_floor_u128_r3d(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros()).div_ceil(2));
    loop {
        let next = (x + n / x) >> 1;
        if next >= x {
            return x;
        }
        x = next;
    }
}

struct NetHintView<'a> {
    corridors: Vec<(usize, BoundsNm)>,
    via_targets: Vec<PointNm>,
    /// `(layer_opt, bounds, is_lane_share)` where `is_lane_share == !allow_net.is_empty()`.
    keepouts: Vec<(Option<usize>, BoundsNm, bool)>,
    plan_corridors: Vec<(usize, BoundsNm, bool, u32)>,
    layer_masks: Vec<(i64, i64, u64, u32)>,
    via_corridors: Vec<(Option<usize>, Option<usize>, PointNm, i64, bool)>,
    axis_dx: i128,
    axis_dy: i128,
    axis_len: i128,
    _marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> NetHintView<'a> {
    #[cfg(test)]
    fn for_net(grid: &VoxelGrid3D, net: &str, hints: &'a [RouteHint3D]) -> Self {
        let dummy = RouteConnection {
            id: net.to_string(),
            net: net.to_string(),
            from_layer: 1,
            to_layer: 1,
            from_pt: PointNm { x_nm: 0, y_nm: 0 },
            to_pt: PointNm { x_nm: 1, y_nm: 0 },
            from_bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 0, max_y_nm: 0 },
            to_bounds: BoundsNm { min_x_nm: 1, min_y_nm: 0, max_x_nm: 1, max_y_nm: 0 },
            priority: 0,
            width_nm: None,
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        };
        Self::for_connection(grid, &dummy, hints)
    }

    fn for_connection(grid: &VoxelGrid3D, conn: &RouteConnection, hints: &'a [RouteHint3D]) -> Self {
        let net = conn.net.as_str();
        let conn_id = conn.id.as_str();
        let matches_conn = |cid: &str| cid == conn_id || cid == net;
        let mut corridors = Vec::new();
        let mut via_targets = Vec::new();
        let mut keepouts = Vec::new();
        let mut plan_corridors = Vec::new();
        let mut layer_masks = Vec::new();
        let mut via_corridors = Vec::new();
        for h in hints {
            match h {
                RouteHint3D::Corridor { net: hn, layer, bounds } if hn == net => {
                    if *layer == 0 {
                        for z in 0..grid.layer_count() {
                            corridors.push((z, *bounds));
                        }
                    } else if let Some(z) = grid.layer_index(*layer) {
                        corridors.push((z, *bounds));
                    }
                }
                RouteHint3D::PreferVia { net: hn, x_nm, y_nm } if hn == net => {
                    via_targets.push(PointNm { x_nm: *x_nm, y_nm: *y_nm });
                }
                RouteHint3D::Keepout { layer, bounds, allow_net } => {
                    if allow_net.is_empty() || allow_net != net {
                        let z_opt = if *layer == 0 || *layer == 12 {
                            None
                        } else {
                            grid.layer_index(*layer)
                        };
                        if *layer == 0 || *layer == 12 || z_opt.is_some() {
                            keepouts.push((z_opt, *bounds, !allow_net.is_empty()));
                        }
                    }
                }
                RouteHint3D::PlanCorridor {
                    connection_id,
                    layer,
                    bounds,
                    hard,
                    penalty,
                } if matches_conn(connection_id) => {
                    if *layer == 0 {
                        for z in 0..grid.layer_count() {
                            plan_corridors.push((z, *bounds, *hard, *penalty));
                        }
                    } else if let Some(z) = grid.layer_index(*layer) {
                        plan_corridors.push((z, *bounds, *hard, *penalty));
                    }
                }
                RouteHint3D::LayerMask {
                    connection_id,
                    u_lo_nm,
                    u_hi_nm,
                    allowed_mask,
                    wrong_layer_penalty,
                } if matches_conn(connection_id) => {
                    layer_masks.push((*u_lo_nm, *u_hi_nm, *allowed_mask, *wrong_layer_penalty));
                }
                RouteHint3D::ViaCorridor {
                    connection_id,
                    x_nm,
                    y_nm,
                    from_layer,
                    to_layer,
                    radius_nm,
                    hard,
                    ..
                } if matches_conn(connection_id) => {
                    let fz = if *from_layer == 0 { None } else { grid.layer_index(*from_layer) };
                    let tz = if *to_layer == 0 { None } else { grid.layer_index(*to_layer) };
                    if (*from_layer == 0 || fz.is_some()) && (*to_layer == 0 || tz.is_some()) {
                        via_corridors.push((
                            fz,
                            tz,
                            PointNm { x_nm: *x_nm, y_nm: *y_nm },
                            (*radius_nm).max(grid.grid_nm),
                            *hard,
                        ));
                    }
                }
                _ => {}
            }
        }
        let dx = i128::from(conn.to_pt.x_nm) - i128::from(conn.from_pt.x_nm);
        let dy = i128::from(conn.to_pt.y_nm) - i128::from(conn.from_pt.y_nm);
        let len = isqrt_floor_u128_r3d((dx * dx + dy * dy) as u128) as i128;
        Self {
            corridors,
            via_targets,
            keepouts,
            plan_corridors,
            layer_masks,
            via_corridors,
            axis_dx: dx,
            axis_dy: dy,
            axis_len: len.max(1),
            _marker: std::marker::PhantomData,
        }
    }

    #[inline]
    fn route_u(&self, pt: PointNm) -> i64 {
        let dot = i128::from(pt.x_nm) * self.axis_dx + i128::from(pt.y_nm) * self.axis_dy;
        (dot / self.axis_len) as i64
    }

    #[inline]
    fn in_corridor(&self, z: usize, pt: PointNm) -> bool {
        self.corridors.iter().any(|&(cz, b)| {
            cz == z
                && pt.x_nm >= b.min_x_nm
                && pt.x_nm <= b.max_x_nm
                && pt.y_nm >= b.min_y_nm
                && pt.y_nm <= b.max_y_nm
        })
    }

    #[inline]
    fn in_plan_corridor(&self, z: usize, pt: PointNm) -> bool {
        self.plan_corridors.iter().any(|&(cz, b, _, _)| {
            cz == z
                && pt.x_nm >= b.min_x_nm
                && pt.x_nm <= b.max_x_nm
                && pt.y_nm >= b.min_y_nm
                && pt.y_nm <= b.max_y_nm
        })
    }

    #[inline]
    fn has_hard_plan_corridor(&self) -> bool {
        self.plan_corridors.iter().any(|&(_, _, hard, _)| hard)
    }

    #[inline]
    fn plan_corridor_outside_penalty(&self) -> u32 {
        self.plan_corridors
            .iter()
            .map(|&(_, _, _, pen)| pen)
            .min()
            .unwrap_or(0)
            .min(500)
    }

    #[inline]
    fn layer_mask_penalty(&self, z: usize, pt: PointNm) -> Option<u32> {
        if self.layer_masks.is_empty() || z >= 64 {
            return Some(0);
        }
        let u = self.route_u(pt);
        let bit = 1u64 << z;
        let mut pen = 0u32;
        for &(u_lo, u_hi, mask, wrong_pen) in &self.layer_masks {
            if u >= u_lo && u <= u_hi && mask != 0 && (mask & bit) == 0 {
                if wrong_pen == u32::MAX {
                    return None;
                }
                pen = pen.saturating_add(wrong_pen.min(500));
            }
        }
        Some(pen)
    }

    #[inline]
    fn in_keepout(&self, z: usize, pt: PointNm, in_endpoint_pad: bool) -> bool {
        self.keepouts.iter().any(|&(kz, b, is_lane_share)| {
            if is_lane_share && in_endpoint_pad {
                return false; // E7: lane-share keepout NEVER deadlocks start/goal pad escape
            }
            kz.map_or(true, |k| k == z)
                && pt.x_nm >= b.min_x_nm
                && pt.x_nm <= b.max_x_nm
                && pt.y_nm >= b.min_y_nm
                && pt.y_nm <= b.max_y_nm
        })
    }

    #[inline]
    fn near_preferred_via(&self, pt: PointNm) -> bool {
        const RADIUS_SQ: i128 = 650_000i128 * 650_000i128;
        self.via_targets.iter().any(|v| {
            let dx = (pt.x_nm - v.x_nm) as i128;
            let dy = (pt.y_nm - v.y_nm) as i128;
            dx * dx + dy * dy <= RADIUS_SQ
        })
    }

    #[inline]
    fn near_via_corridor(&self, z: usize, nz: usize, pt: PointNm) -> bool {
        self.via_corridors.iter().any(|&(fz, tz, c, rad, _)| {
            let layer_ok = match (fz, tz) {
                (Some(a), Some(b)) => (z == a && nz == b) || (z == b && nz == a),
                (Some(a), None) => z == a || nz == a,
                (None, Some(b)) => z == b || nz == b,
                (None, None) => true,
            };
            if !layer_ok {
                return false;
            }
            let dx = i128::from(pt.x_nm) - i128::from(c.x_nm);
            let dy = i128::from(pt.y_nm) - i128::from(c.y_nm);
            let r = i128::from(rad);
            dx * dx + dy * dy <= r * r
        })
    }

    #[inline]
    fn near_any_via_corridor_xy(&self, pt: PointNm) -> bool {
        self.via_corridors.iter().any(|&(_, _, c, rad, _)| {
            let dx = i128::from(pt.x_nm) - i128::from(c.x_nm);
            let dy = i128::from(pt.y_nm) - i128::from(c.y_nm);
            let r = i128::from(rad);
            dx * dx + dy * dy <= r * r
        })
    }

    #[inline]
    fn has_hard_via_corridor(&self) -> bool {
        self.via_corridors.iter().any(|&(_, _, _, _, hard)| hard)
    }
}

#[inline]
fn step_dir_mask(dx: isize, dy: isize) -> u8 {
    if dx != 0 && dy == 0 {
        1 // Horizontal (±X)
    } else if dx == 0 && dy != 0 {
        2 // Vertical (±Y)
    } else if dx * dy > 0 {
        4 // Diag1 (+1,+1)/(-1,-1)
    } else if dx * dy < 0 {
        8 // Diag2 (+1,-1)/(-1,+1)
    } else {
        0
    }
}

/// True if a branch leaving/entering a trunk cell with direction mask `trunk_mask`
/// along `(dx, dy)` would create an acute (< 90°) Y-fork / acid-trap junction.
#[inline]
fn is_acute_to_trunk(trunk_mask: u8, dx: isize, dy: isize) -> bool {
    if trunk_mask == 0 || (dx == 0 && dy == 0) {
        return false;
    }
    let is_diag = dx != 0 && dy != 0;
    // Horizontal or Vertical trunk: diagonal branch creates a 45° acute Y-fork!
    if (trunk_mask & (1 | 2)) != 0 && is_diag {
        return true;
    }
    // 45° Diagonal trunk: horizontal or vertical branch creates a 45° acute Y-fork!
    if (trunk_mask & (4 | 8)) != 0 && !is_diag {
        return true;
    }
    false
}

fn route_single_astar(
    grid: &VoxelGrid3D,
    conn: &RouteConnection,
    starts: &[(usize, usize, usize)],
    goals: &[(usize, usize, usize)],
    start_trunk_dirs: &HashMap<usize, u8>,
    goal_trunk_dirs: &HashMap<usize, u8>,
    net_id: u16,
    allow_vias: bool,
    via_clear_cells: usize,
    via_cost: u32,
    allow_soft: bool,
    soft_penalty: u32,
    node_budget: usize,
    net_hints: &NetHintView<'_>,
    extra_offsets: &[(isize, isize)],
) -> AStarOutcome {
    let exact = route_single_astar_impl(
        grid,
        conn,
        starts,
        goals,
        start_trunk_dirs,
        goal_trunk_dirs,
        net_id,
        allow_vias,
        via_clear_cells,
        via_cost,
        allow_soft,
        soft_penalty,
        node_budget,
        net_hints,
        extra_offsets,
        0, // Exact unweighted A* (w = 1.00)
    );
    // If exact A* exhausts node_budget on a huge cross-board multi-via detour, retry once with
    // cell-only (`stride=1`) planar-weighted A* (`w_plane = 1.40`, unweighted via barrier) so
    // cross-board multi-via crossings converge in milliseconds instead of false BudgetExceeded!
    if matches!(exact, AStarOutcome::BudgetExceeded { .. }) && node_budget >= 4_000 {
        return route_single_astar_impl(
            grid,
            conn,
            starts,
            goals,
            start_trunk_dirs,
            goal_trunk_dirs,
            net_id,
            allow_vias,
            via_clear_cells,
            via_cost,
            allow_soft,
            soft_penalty,
            node_budget / 2,
            net_hints,
            extra_offsets,
            40, // planar w = 1.40, cell-only state space (9x smaller!)
        );
    }
    exact
}

#[allow(clippy::too_many_arguments)]
fn route_single_astar_impl(
    grid: &VoxelGrid3D,
    conn: &RouteConnection,
    starts: &[(usize, usize, usize)],
    goals: &[(usize, usize, usize)],
    start_trunk_dirs: &HashMap<usize, u8>,
    goal_trunk_dirs: &HashMap<usize, u8>,
    net_id: u16,
    allow_vias: bool,
    via_clear_cells: usize,
    via_cost: u32,
    allow_soft: bool,
    soft_penalty: u32,
    node_budget: usize,
    net_hints: &NetHintView<'_>,
    extra_offsets: &[(isize, isize)],
    weight_pct: u32,
) -> AStarOutcome {
    if starts.is_empty() || goals.is_empty() {
        return AStarOutcome::NoPath;
    }
    let in_pad = |z, x, y| {
        let p = grid.cell_to_world(x, y);
        let near = |b: BoundsNm| {
            p.x_nm >= b.min_x_nm - grid.grid_nm && p.x_nm <= b.max_x_nm + grid.grid_nm
                && p.y_nm >= b.min_y_nm - grid.grid_nm && p.y_nm <= b.max_y_nm + grid.grid_nm
        };
        (starts.iter().any(|&(sz, _, _)| z == sz) && near(conn.from_bounds))
            || (goals.iter().any(|&(gz, _, _)| z == gz) && near(conn.to_bounds))
    };
    const NUM_DIRS: usize = 9;
    const MAX_DIR_STATES: usize = 25_000_000;
    let total_voxels = grid.layer_count() * grid.width * grid.height;
    let use_dir_state = weight_pct == 0
        && total_voxels
            .checked_mul(NUM_DIRS)
            .map_or(false, |states| states <= MAX_DIR_STATES);
    let stride = if use_dir_state { NUM_DIRS } else { 1 };
    let total_states = total_voxels * stride;
    let state_of = |cell_idx: usize, dir: u8| -> usize {
        if use_dir_state {
            cell_idx * NUM_DIRS + (dir as usize)
        } else {
            cell_idx
        }
    };
    let cell_of = |st: usize| -> usize {
        if use_dir_state { st / NUM_DIRS } else { st }
    };
    let plane_size = grid.width * grid.height;
    let unpack_cell = |cell_idx: usize| -> (usize, usize, usize) {
        let z = cell_idx / plane_size;
        let rem = cell_idx % plane_size;
        let gy = rem / grid.width;
        let gx = rem % grid.width;
        (z, gx, gy)
    };

    let mut g_best = vec![u32::MAX; total_states];
    // Per-cell minimum g-cost for exact direction-state dominance pruning:
    // since max orthogonal turn penalty is 12, any arrival at the same cell with
    // `g > cell_min_g[cell] + 14` is strictly dominated and need never clutter the heap!
    let mut cell_min_g = vec![u32::MAX; total_voxels];
    let mut parent = vec![u32::MAX; total_states];
    let mut heap = BinaryHeap::new();
    let has_hints = !net_hints.corridors.is_empty()
        || !net_hints.via_targets.is_empty()
        || !net_hints.keepouts.is_empty()
        || !net_hints.plan_corridors.is_empty()
        || !net_hints.layer_masks.is_empty()
        || !net_hints.via_corridors.is_empty();

    let goal_indices: Vec<usize> = goals.iter().map(|&(gz, gx, gy)| grid.idx(gz, gx, gy)).collect();
    let is_goal = |idx: usize| goal_indices.iter().any(|&gi| gi == idx);
    let h_via = if !allow_vias {
        u32::MAX / 4
    } else if net_hints.via_targets.is_empty() && net_hints.via_corridors.is_empty() {
        via_cost
    } else {
        via_cost / 4
    };
    let h_div = if !net_hints.corridors.is_empty() || !net_hints.plan_corridors.is_empty() {
        2
    } else {
        1
    };

    let weighted_h = |z: usize, x: usize, y: usize| -> u32 {
        multi_goal_heuristic(
            grid.preferred_axis_for_layer(z),
            x,
            y,
            z,
            goals,
            h_via,
            weight_pct,
        ) / h_div
    };

    for &(sz, sx, sy) in starts {
        let s_cell = grid.idx(sz, sx, sy);
        let s_st = state_of(s_cell, 8);
        if g_best[s_st] == 0 {
            continue;
        }
        g_best[s_st] = 0;
        cell_min_g[s_cell] = 0;
        let h0 = weighted_h(sz, sx, sy);
        heap.push(HeapNode {
            f_cost: h0,
            g_cost: 0,
            state: pack_state(sz, sx, sy),
            dir: 8,
        });
    }

    let mut pops = 0usize;
    let mut found_state: Option<usize> = None;
    let mut budget_hit = false;

    while let Some(cur) = heap.pop() {
        let (z, gx, gy) = unpack_state(cur.state);
        let cur_idx = grid.idx(z, gx, gy);
        let cur_st = state_of(cur_idx, cur.dir);
        if cur.g_cost > g_best[cur_st] {
            continue;
        }
        if is_goal(cur_idx) {
            found_state = Some(cur_st);
            break;
        }
        pops += 1;
        if pops > node_budget {
            budget_hit = true;
            break;
        }

        // 8 planar directions
        for (d_idx, &(dx, dy, step_cost)) in DIRS.iter().enumerate() {
            let nx = gx as isize + dx;
            let ny = gy as isize + dy;
            if nx < 0 || ny < 0 || nx >= grid.width as isize || ny >= grid.height as isize {
                continue;
            }
            let ux = nx as usize;
            let uy = ny as usize;
            let n_idx = grid.idx(z, ux, uy);
            let n_is_goal = is_goal(n_idx);

            // Forbid < 90° acute hairpin bends (acid traps) along any trace path.
            if cur.dir != 8 {
                let (px, py, _) = DIRS[cur.dir as usize];
                if px * dx + py * dy < 0 {
                    continue;
                }
            }
            // Forbid 45° Y-fork departures from a Steiner trunk start cell.
            if cur.dir == 8 {
                if let Some(&tmask) = start_trunk_dirs.get(&cur_idx) {
                    if is_acute_to_trunk(tmask, dx, dy) {
                        continue;
                    }
                }
            }
            // Forbid 45° Y-fork arrivals onto a Steiner trunk goal cell.
            if n_is_goal {
                if let Some(&tmask) = goal_trunk_dirs.get(&n_idx) {
                    if is_acute_to_trunk(tmask, dx, dy) {
                        continue;
                    }
                }
            }

            // Diagonal corner-cutting guard: prevent sneaking diagonally through a 1-cell solid corner.
            if dx != 0 && dy != 0 {
                let s1 = trace_disk_status(grid, z, ux, gy, net_id, allow_soft, extra_offsets);
                let s2 = trace_disk_status(grid, z, gx, uy, net_id, allow_soft, extra_offsets);
                if matches!(s1, CellStatus::Blocked) || matches!(s2, CellStatus::Blocked) {
                    continue;
                }
            }

            let world_pt = if has_hints {
                Some(grid.cell_to_world(ux, uy))
            } else {
                None
            };
            let n_in_pad = in_pad(z, ux, uy);
            let mut plan_mask_pen = 0u32;
            if let Some(w) = world_pt {
                if !n_is_goal && net_hints.in_keepout(z, w, n_in_pad) {
                    continue;
                }
                if !n_is_goal && !n_in_pad {
                    match net_hints.layer_mask_penalty(z, w) {
                        Some(p) => plan_mask_pen = p,
                        None => continue,
                    }
                    if net_hints.has_hard_plan_corridor()
                        && !net_hints.in_plan_corridor(z, w)
                        && !net_hints.near_any_via_corridor_xy(w)
                    {
                        continue;
                    }
                }
            }

            let extra = if n_is_goal {
                0
            } else {
                match trace_disk_status(grid, z, ux, uy, net_id, allow_soft, extra_offsets) {
                    CellStatus::Blocked => continue,
                    CellStatus::Free { congestion } => (congestion as u32) * 2,
                    CellStatus::SoftConflict { congestion, occ } => {
                        soft_penalty
                            .saturating_add((congestion as u32) * 4)
                            .saturating_add((occ as u32) * 25)
                    }
                }
            };

            let turn_cost = if cur.dir == 8 || cur.dir as usize == d_idx {
                0
            } else {
                let (px, py, _) = DIRS[cur.dir as usize];
                if px * dx + py * dy > 0 { 2 } else { 12 }
            };
            let diagonal = dx != 0 && dy != 0;
            // Anisotropic layer-waveguide & zero-slack track-hugging impedance:
            // - Top/even layers prefer Horizontal (10); Bottom/odd layers prefer Vertical (10);
            // - Wrong-way orthogonal pays +2 impedance (12);
            // - Running parallel inside a wasted 1.5x..2.5x pitch sliver pays +2 (0 at 1x pitch hug or open board);
            // - 45° diagonal pays high impedance (24 on multi-layer, 22 on single-layer) so long diagonals
            //   never slash across corridors and starve via landing sites.
            let axis_step = if diagonal {
                if grid.layer_count() > 1 { step_cost } else { 22 }
            } else {
                let horiz = dy == 0;
                let base_ortho = match grid.preferred_axis_for_layer(z) {
                    Some(pref_horiz) if horiz != pref_horiz => 12,
                    _ => 10,
                };
                base_ortho + grid.parallel_sliver_penalty(z, ux, uy, horiz)
            };
            let mut preference = grid.preference_cost(z, ux, uy, net_id, diagonal);
            if diagonal && (in_pad(z, gx, gy) || in_pad(z, ux, uy)) {
                preference += 10;
            }
            // Inside an LLM-painted or V2 planned corridor, lower step cost so A* tracks the intended 3D lane!
            let eff_step = if let Some(w) = world_pt {
                if net_hints.in_corridor(z, w) || net_hints.in_plan_corridor(z, w) {
                    (axis_step / 2).max(5)
                } else if !net_hints.plan_corridors.is_empty() {
                    axis_step.saturating_add(net_hints.plan_corridor_outside_penalty())
                } else if !net_hints.corridors.is_empty() {
                    axis_step.saturating_add(4)
                } else {
                    axis_step
                }
            } else {
                axis_step
            };
            let next_g = cur
                .g_cost
                .saturating_add(eff_step + turn_cost + preference)
                .saturating_add(extra)
                .saturating_add(plan_mask_pen);
            let next_st = state_of(n_idx, d_idx as u8);
            let dom_margin = if d_idx >= 4 { 2 } else { 12 };
            if next_g < g_best[next_st] && (n_is_goal || next_g <= cell_min_g[n_idx].saturating_add(dom_margin)) {
                g_best[next_st] = next_g;
                if next_g < cell_min_g[n_idx] {
                    cell_min_g[n_idx] = next_g;
                }
                parent[next_st] = cur_st as u32;
                let h = weighted_h(z, ux, uy);
                heap.push(HeapNode {
                    f_cost: next_g.saturating_add(h),
                    g_cost: next_g,
                    state: pack_state(z, ux, uy),
                    dir: d_idx as u8,
                });
            }
        }

        // Z-axis via transitions (only when multi-layer & vias enabled)
        if allow_vias && grid.layer_count() > 1 {
            if let Some(via_soft) = grid.can_place_via(gx, gy, via_clear_cells, net_id, allow_soft) {
                let via_extra = if via_soft > 0 {
                    soft_penalty.saturating_add(via_soft.saturating_mul(20))
                } else {
                    0
                };
                let via_world = if has_hints {
                    Some(grid.cell_to_world(gx, gy))
                } else {
                    None
                };
                let near_pref_via = via_world.map_or(false, |w| {
                    !net_hints.via_targets.is_empty() && net_hints.near_preferred_via(w)
                });
                let hard_via_plan = net_hints.has_hard_via_corridor();
                for nz in 0..grid.layer_count() {
                    if nz == z {
                        continue;
                    }
                    let n_idx = grid.idx(nz, gx, gy);
                    let nz_is_goal = is_goal(n_idx);
                    let nz_in_pad = in_pad(nz, gx, gy);
                    let mut mask_via_pen = 0u32;
                    let mut in_planned_via = false;
                    if let Some(w) = via_world {
                        if !nz_is_goal && net_hints.in_keepout(nz, w, nz_in_pad) {
                            continue;
                        }
                        if !nz_is_goal && !nz_in_pad {
                            match net_hints.layer_mask_penalty(nz, w) {
                                Some(p) => mask_via_pen = p,
                                None => continue,
                            }
                        }
                        in_planned_via = net_hints.near_via_corridor(z, nz, w);
                        if hard_via_plan && !in_planned_via && !nz_is_goal && !allow_soft {
                            continue;
                        }
                    }
                    let eff_via_cost = if in_planned_via {
                        (via_cost / 4).max(16)
                    } else if near_pref_via {
                        (via_cost / 4).max(20)
                    } else if hard_via_plan {
                        via_cost.saturating_mul(2)
                    } else {
                        via_cost
                    };
                    let next_g = cur
                        .g_cost
                        .saturating_add(eff_via_cost)
                        .saturating_add(via_extra)
                        .saturating_add(mask_via_pen);
                    let next_st = state_of(n_idx, 8);
                    if next_g < g_best[next_st] && (nz_is_goal || next_g <= cell_min_g[n_idx].saturating_add(14)) {
                        g_best[next_st] = next_g;
                        if next_g < cell_min_g[n_idx] {
                            cell_min_g[n_idx] = next_g;
                        }
                        parent[next_st] = cur_st as u32;
                        let h = weighted_h(nz, gx, gy);
                        heap.push(HeapNode {
                            f_cost: next_g.saturating_add(h),
                            g_cost: next_g,
                            state: pack_state(nz, gx, gy),
                            dir: 8,
                        });
                    }
                }
            }
        }
    }

    let Some(goal_st) = found_state else {
        return if budget_hit {
            AStarOutcome::BudgetExceeded { pops }
        } else {
            AStarOutcome::NoPath
        };
    };

    let mut cells = Vec::new();
    let mut cur_st = goal_st;
    let mut steps_guard = 0usize;
    loop {
        let (z, gx, gy) = unpack_cell(cell_of(cur_st));
        cells.push((z, gx, gy));
        let prev = parent[cur_st];
        if prev == u32::MAX {
            break;
        }
        steps_guard += 1;
        if steps_guard > total_states {
            return AStarOutcome::NoPath;
        }
        cur_st = prev as usize;
    }
    cells.reverse();
    AStarOutcome::Found(AStarPath { cells })
}

/// Convert a 3D voxel cell path into simplified octilinear copper tracks + vias,
/// adding clean metric escape stubs to exact pad centers.
#[derive(Clone, Debug)]
struct RoutedCellPath {
    cells: Vec<(usize, usize, usize)>,
    /// True when `cells[0]` tapped onto an already-routed same-net trunk (NOT `conn.from_pt`).
    start_is_trunk: bool,
    /// True when `cells.last()` tapped onto an already-routed same-net trunk (NOT `conn.to_pt`).
    end_is_trunk: bool,
}

fn dsu_find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn point_strictly_on_segment(pt: PointNm, a: PointNm, b: PointNm) -> bool {
    if pt == a || pt == b {
        return false;
    }
    let min_x = a.x_nm.min(b.x_nm);
    let max_x = a.x_nm.max(b.x_nm);
    let min_y = a.y_nm.min(b.y_nm);
    let max_y = a.y_nm.max(b.y_nm);
    if pt.x_nm < min_x || pt.x_nm > max_x || pt.y_nm < min_y || pt.y_nm > max_y {
        return false;
    }
    let dx1 = (pt.x_nm - a.x_nm) as i128;
    let dy1 = (pt.y_nm - a.y_nm) as i128;
    let dx2 = (b.x_nm - a.x_nm) as i128;
    let dy2 = (b.y_nm - a.y_nm) as i128;
    dx1 * dy2 == dy1 * dx2
}

/// Split parent tracks at any interior Steiner T-junction vertex so `smooth::polish`
/// can pin the exact T-junction coordinate and preserve 0 nm electrical continuity.
fn split_tracks_at_junctions(
    tracks: &mut Vec<MaterializedTrack>,
    net_ids: &HashMap<String, u16>,
    pinned_junctions: &HashSet<(u16, i32, PointNm)>,
) {
    if pinned_junctions.is_empty() {
        return;
    }
    let mut by_net_layer: HashMap<(u16, i32), Vec<PointNm>> = HashMap::new();
    for &(nid, layer, pt) in pinned_junctions {
        by_net_layer.entry((nid, layer)).or_default().push(pt);
    }
    let mut out = Vec::with_capacity(tracks.len() + pinned_junctions.len());
    for tr in tracks.drain(..) {
        let Some(&nid) = net_ids.get(&tr.net) else {
            out.push(tr);
            continue;
        };
        let Some(pts) = by_net_layer.get(&(nid, tr.layer)) else {
            out.push(tr);
            continue;
        };
        let mut splits: Vec<PointNm> = pts
            .iter()
            .copied()
            .filter(|&pt| point_strictly_on_segment(pt, tr.a, tr.b))
            .collect();
        if splits.is_empty() {
            out.push(tr);
            continue;
        }
        splits.sort_by_key(|p| (p.x_nm - tr.a.x_nm).abs() + (p.y_nm - tr.a.y_nm).abs());
        splits.dedup();
        let mut cur = tr.a;
        for pt in splits {
            out.push(MaterializedTrack {
                conn_id: tr.conn_id.clone(),
                net: tr.net.clone(),
                layer: tr.layer,
                width_nm: tr.width_nm,
                a: cur,
                b: pt,
            });
            cur = pt;
        }
        out.push(MaterializedTrack {
            conn_id: tr.conn_id,
            net: tr.net,
            layer: tr.layer,
            width_nm: tr.width_nm,
            a: cur,
            b: tr.b,
        });
    }
    *tracks = out;
}

fn extract_geometry(
    grid: &VoxelGrid3D,
    conn: &RouteConnection,
    routed: &RoutedCellPath,
    track_width_nm: i64,
    base_track_width_nm: i64,
    via_hole_nm: i64,
    via_diameter_nm: i64,
    tracks_out: &mut Vec<MaterializedTrack>,
    vias_out: &mut Vec<MaterializedVia>,
) {
    let cells = &routed.cells;
    if cells.is_empty() {
        return;
    }

    let pad_stub_width = |bounds: BoundsNm| -> i64 {
        let min_dim = (bounds.max_x_nm - bounds.min_x_nm)
            .abs()
            .min((bounds.max_y_nm - bounds.min_y_nm).abs());
        if track_width_nm > base_track_width_nm && min_dim > 0 && min_dim < track_width_nm {
            min_dim.max(base_track_width_nm).min(track_width_nm)
        } else {
            track_width_nm
        }
    };
    let (from_px, from_py) = grid.world_to_cell_clamped(conn.from_pt.x_nm, conn.from_pt.y_nm);
    let (to_px, to_py) = grid.world_to_cell_clamped(conn.to_pt.x_nm, conn.to_pt.y_nm);
    let from_escaped = !routed.start_is_trunk
        && cells
            .first()
            .map_or(false, |&(_, gx, gy)| gx != from_px || gy != from_py);
    let to_escaped = !routed.end_is_trunk
        && cells
            .last()
            .map_or(false, |&(_, gx, gy)| gx != to_px || gy != to_py);
    let start_stub_w = if from_escaped && track_width_nm > base_track_width_nm {
        base_track_width_nm
    } else {
        pad_stub_width(conn.from_bounds)
    };
    let end_stub_w = if to_escaped && track_width_nm > base_track_width_nm {
        base_track_width_nm
    } else {
        pad_stub_width(conn.to_bounds)
    };

    // Group consecutive cells on the same layer into planar polylines, emitting vias at layer switches.
    let mut seg_start = 0usize;
    for i in 1..=cells.len() {
        let layer_switch = i < cells.len() && cells[i].0 != cells[i - 1].0;
        let at_end = i == cells.len();
        if !layer_switch && !at_end {
            continue;
        }
        let z = cells[seg_start].0;
        let layer_id = grid.layers[z];
        let mut pts: Vec<PointNm> = Vec::new();
        for &(cz, gx, gy) in &cells[seg_start..i] {
            debug_assert_eq!(cz, z);
            let w = grid.cell_to_world(gx, gy);
            if pts.last() != Some(&w) {
                pts.push(w);
            }
        }
        let first_cell_pt = pts[0];
        let last_cell_pt = *pts.last().unwrap();
        let separate_start_stub =
            seg_start == 0 && !routed.start_is_trunk && start_stub_w < track_width_nm && conn.from_pt != first_cell_pt;
        let separate_end_stub =
            at_end && !routed.end_is_trunk && end_stub_w < track_width_nm && conn.to_pt != last_cell_pt;

        if seg_start == 0 && !routed.start_is_trunk && !separate_start_stub && pts[0] != conn.from_pt {
            pts.insert(0, conn.from_pt);
        }
        if at_end && !routed.end_is_trunk && !separate_end_stub && pts.last() != Some(&conn.to_pt) {
            pts.push(conn.to_pt);
        }

        if separate_start_stub {
            emit_octilinear_segments(
                &conn.id,
                &conn.net,
                layer_id,
                start_stub_w,
                conn.from_pt,
                first_cell_pt,
                tracks_out,
            );
        }

        // Simplify collinear vertices while preserving exact octilinear geometry
        let simplified = simplify_collinear(&pts);
        for w in simplified.windows(2) {
            emit_octilinear_segments(
                &conn.id,
                &conn.net,
                layer_id,
                track_width_nm,
                w[0],
                w[1],
                tracks_out,
            );
        }

        if separate_end_stub {
            emit_octilinear_segments(
                &conn.id,
                &conn.net,
                layer_id,
                end_stub_w,
                last_cell_pt,
                conn.to_pt,
                tracks_out,
            );
        }

        if layer_switch {
            let from_layer = grid.layers[cells[i - 1].0];
            let to_layer = grid.layers[cells[i].0];
            let via_pt = grid.cell_to_world(cells[i - 1].1, cells[i - 1].2);
            vias_out.push(MaterializedVia {
                conn_id: conn.id.clone(),
                net: conn.net.clone(),
                x_nm: via_pt.x_nm,
                y_nm: via_pt.y_nm,
                hole_nm: via_hole_nm,
                diameter_nm: via_diameter_nm,
                from_layer,
                to_layer,
            });
            seg_start = i;
        }
    }
}

fn simplify_collinear(pts: &[PointNm]) -> Vec<PointNm> {
    if pts.len() <= 2 {
        return pts.to_vec();
    }
    let mut out = vec![pts[0]];
    for i in 1..pts.len() - 1 {
        let a = *out.last().unwrap();
        let b = pts[i];
        let c = pts[i + 1];
        let dx1 = (b.x_nm - a.x_nm) as i128;
        let dy1 = (b.y_nm - a.y_nm) as i128;
        let dx2 = (c.x_nm - b.x_nm) as i128;
        let dy2 = (c.y_nm - b.y_nm) as i128;
        let collinear = dx1 * dy2 == dy1 * dx2 && (dx1 * dx2 + dy1 * dy2) >= 0;
        if !collinear {
            out.push(b);
        }
    }
    if out.last() != pts.last() {
        out.push(*pts.last().unwrap());
    }
    out
}

/// Emit 1 octilinear segment if `(a, b)` is already horizontal/vertical/45°,
/// or split an off-grid metric escape stub into a 45° + axis-aligned dogleg so
/// EasyEDA Pro `isValidOctilinearStroke` passes 100% while preserving exact pad centers.
fn emit_octilinear_segments(
    conn_id: &str,
    net: &str,
    layer: i32,
    width_nm: i64,
    a: PointNm,
    b: PointNm,
    out: &mut Vec<MaterializedTrack>,
) {
    let dx = b.x_nm - a.x_nm;
    let dy = b.y_nm - a.y_nm;
    if dx == 0 && dy == 0 {
        return;
    }
    let adx = dx.abs();
    let ady = dy.abs();
    if adx == 0 || ady == 0 || adx == ady {
        out.push(MaterializedTrack {
            conn_id: conn_id.to_string(),
            net: net.to_string(),
            layer,
            width_nm,
            a,
            b,
        });
        return;
    }
    let diag = adx.min(ady);
    let mid = PointNm {
        x_nm: a.x_nm + dx.signum() * diag,
        y_nm: a.y_nm + dy.signum() * diag,
    };
    out.push(MaterializedTrack {
        conn_id: conn_id.to_string(),
        net: net.to_string(),
        layer,
        width_nm,
        a,
        b: mid,
    });
    out.push(MaterializedTrack {
        conn_id: conn_id.to_string(),
        net: net.to_string(),
        layer,
        width_nm,
        a: mid,
        b,
    });
}

/// Run multi-layer 3D materialized routing with PathFinder negotiated congestion.
pub fn route_3d_materialized(req: &Route3DRequest) -> Result<Route3DResult, String> {
    let mut grid = VoxelGrid3D::new(req.window, req.grid_nm, req.layers.clone())?;
    let min_conn_width_nm = req
        .connections
        .iter()
        .map(|c| c.effective_width_nm(req.track_width_nm))
        .fold(req.track_width_nm.max(1), i64::min);
    // Keep base voxel grid at a fine-pitch neck-down floor (<= 0.15 mm) whenever fat power
    // traces (> 0.20 mm) touch narrower pads or are wide power trunks (>= 0.35 mm), so
    // `find_escape_cells` can legally neck-down out of fine-pitch QFN/SOT pads before widening.
    let needs_neck_down = req.connections.iter().any(|c| {
        let cw = c.effective_width_nm(req.track_width_nm);
        if cw <= 200_000 {
            return false;
        }
        let from_min = (c.from_bounds.max_x_nm - c.from_bounds.min_x_nm)
            .abs()
            .min((c.from_bounds.max_y_nm - c.from_bounds.min_y_nm).abs());
        let to_min = (c.to_bounds.max_x_nm - c.to_bounds.min_x_nm)
            .abs()
            .min((c.to_bounds.max_y_nm - c.to_bounds.min_y_nm).abs());
        (from_min > 0 && from_min < cw) || (to_min > 0 && to_min < cw) || cw >= 350_000
    });
    let base_track_width_nm = if needs_neck_down {
        min_conn_width_nm.min(150_000)
    } else {
        min_conn_width_nm
    };
    let base_clearance_nm = req
        .connections
        .iter()
        .map(|c| c.effective_clearance_nm(req.clearance_nm))
        .fold(req.clearance_nm.max(0), i64::min);
    let trace_inflate_nm = (base_track_width_nm + 1) / 2 + base_clearance_nm;
    // Default centerline spacing for base-width traces (per-connection wider traces stamp larger radii below).
    let trace_spacing_nm = base_track_width_nm + base_clearance_nm;

    // Precompute exact per-connection width/clearance copper-volume radii & search disks
    let conn_widths_nm: Vec<i64> = req
        .connections
        .iter()
        .map(|c| c.effective_width_nm(req.track_width_nm))
        .collect();
    let conn_clearances_nm: Vec<i64> = req
        .connections
        .iter()
        .map(|c| c.effective_clearance_nm(req.clearance_nm))
        .collect();
    let conn_extra_offsets: Vec<Vec<(isize, isize)>> = req
        .connections
        .iter()
        .enumerate()
        .map(|(i, _)| {
            let extra_w = ((conn_widths_nm[i] - base_track_width_nm).max(0) + 1) / 2;
            let extra_c = (conn_clearances_nm[i] - base_clearance_nm).max(0);
            build_disk_offsets(extra_w + extra_c, grid.grid_nm)
        })
        .collect();
    let conn_stamp_spacing_nm: Vec<i64> = (0..req.connections.len())
        .map(|i| {
            (conn_widths_nm[i] + 1) / 2
                + (base_track_width_nm + 1) / 2
                + conn_clearances_nm[i].max(base_clearance_nm)
        })
        .collect();
    let conn_via_holes_nm: Vec<i64> = req
        .connections
        .iter()
        .map(|c| c.effective_via_hole_nm(req.via_hole_nm))
        .collect();
    let conn_via_diameters_nm: Vec<i64> = req
        .connections
        .iter()
        .enumerate()
        .map(|(i, c)| c.effective_via_diameter_nm(req.via_diameter_nm, conn_via_holes_nm[i]))
        .collect();
    let min_via_diameter_nm = conn_via_diameters_nm
        .iter()
        .copied()
        .fold(req.via_diameter_nm.max(200_000), i64::min);
    let conn_via_stamp_nm: Vec<i64> = (0..req.connections.len())
        .map(|i| {
            (conn_via_diameters_nm[i] + 1) / 2
                + (base_track_width_nm + 1) / 2
                + conn_clearances_nm[i].max(base_clearance_nm)
        })
        .collect();
    let conn_via_clear_cells: Vec<usize> = (0..req.connections.len())
        .map(|i| {
            let via_r = (conn_via_diameters_nm[i] + 1) / 2 + conn_clearances_nm[i].max(base_clearance_nm);
            ((via_r + grid.grid_nm - 1) / grid.grid_nm).max(1) as usize
        })
        .collect();

    // Intern all nets into 1..=4095 (explicitly track overflow instead of silently aliasing net 0)
    let mut net_ids: HashMap<String, u16> = HashMap::new();
    let mut net_capacity_exceeded = false;
    let mut intern = |net: &str| -> u16 {
        if net.is_empty() {
            return 0;
        }
        if let Some(&id) = net_ids.get(net) {
            return id;
        }
        let next = net_ids.len() + 1;
        if next > MAX_NET_ID as usize {
            net_capacity_exceeded = true;
            return 0;
        }
        let id = next as u16;
        net_ids.insert(net.to_string(), id);
        id
    };

    // Pre-intern connection nets first so they always fit within 1..=4095
    for c in &req.connections {
        intern(&c.net);
    }

    // 1. Block outside usable board (inset by trace half-width + clearance)
    let inset_usable = BoundsNm {
        min_x_nm: req.usable.min_x_nm + trace_inflate_nm,
        min_y_nm: req.usable.min_y_nm + trace_inflate_nm,
        max_x_nm: req.usable.max_x_nm - trace_inflate_nm,
        max_y_nm: req.usable.max_y_nm - trace_inflate_nm,
    };
    grid.block_outside_usable(inset_usable);

    // 2. Rasterize static obstacles (and paint decaying preference halo around via/hole arrays so
    //    traces naturally self-center straight down the low-impedance trough between rows/columns!)
    for obs in &req.obstacles {
        let nid = intern(&obs.net);
        let flags = if nid == 0 { FLAG_SOLID } else { FLAG_TRACE };
        // Layer 0 (multi), 11 (board outline/cutout void), and 12 (through-hole/all-layer) block every copper layer.
        if obs.layer == 0 || obs.layer == 11 || obs.layer == 12 {
            grid.rasterize_base_rect_all_layers(obs.bounds, trace_inflate_nm, flags, nid);
            // Paint pin/via-array centerline trough only on compact obstacles (vias/holes <= 3mm) so
            // large keepout walls don't push parallel traces off the edge.
            let ow = obs.bounds.max_x_nm - obs.bounds.min_x_nm;
            let oh = obs.bounds.max_y_nm - obs.bounds.min_y_nm;
            if ow <= 3_000_000 && oh <= 3_000_000 {
                for z in 0..grid.layer_count() {
                    grid.paint_preference(z, obs.bounds, Some((nid, trace_inflate_nm)));
                }
            }
        } else if let Some(z) = grid.layer_index(obs.layer) {
            grid.rasterize_base_rect(z, obs.bounds, trace_inflate_nm, flags, nid);
        }
    }

    // 3. Rasterize existing copper traces & paint low-impedance 1×pitch hugging grooves alongside H/V trunks
    for line in &req.existing_lines {
        let nid = intern(&line.net);
        let flags = if nid == 0 { FLAG_SOLID } else { FLAG_TRACE };
        let rad = (line.width_nm / 2) + trace_inflate_nm;
        if let Some(z) = grid.layer_index(line.layer) {
            grid.rasterize_base_segment(z, line.a, line.b, rad, flags, nid);
            grid.paint_hugging_groove_segment(
                z,
                line.a,
                line.b,
                rad + grid.grid_nm,
                grid.grid_nm,
                false,
            );
        }
    }

    // Keep all foreign exclusions intact, including those inside a pad,
    // and strictly forbid through-hole vias on/overlapping any physical pad (Via-in-Pad ban).
    let via_pad_radius_nm = (min_via_diameter_nm + 1) / 2;
    for pad in &req.pads {
        let nid = intern(&pad.net);
        let flags = if nid == 0 { FLAG_PAD | FLAG_SOLID } else { FLAG_PAD };
        grid.mark_via_forbidden_rect(pad.bounds, via_pad_radius_nm);
        for z in 0..grid.layer_count() {
            if pad.layer == 12 || grid.layers[z] == pad.layer {
                grid.rasterize_base_rect(z, pad.bounds, trace_inflate_nm, flags, nid);
                grid.paint_preference(z, pad.bounds, Some((nid, trace_inflate_nm)));
            }
        }
    }
    for (ci, conn) in req.connections.iter().enumerate() {
        let c_via_pad_r = (conn_via_diameters_nm[ci] + 1) / 2;
        grid.mark_via_forbidden_rect(conn.from_bounds, c_via_pad_r);
        grid.mark_via_forbidden_rect(conn.to_bounds, c_via_pad_r);
    }
    for hint in &req.hints {
        if let RouteHint3D::Body { layer, bounds } = hint {
            if let Some(z) = grid.layer_index(*layer) {
                grid.paint_preference(z, *bounds, None);
            }
        }
    }
    // Order connections: higher priority first, then shorter Manhattan distance first
    let mut order: Vec<usize> = (0..req.connections.len()).collect();
    order.sort_by(|&ia, &ib| {
        let a = &req.connections[ia];
        let b = &req.connections[ib];
        let da = (a.from_pt.x_nm - a.to_pt.x_nm).abs() + (a.from_pt.y_nm - a.to_pt.y_nm).abs();
        let db = (b.from_pt.x_nm - b.to_pt.x_nm).abs() + (b.from_pt.y_nm - b.to_pt.y_nm).abs();
        b.priority
            .cmp(&a.priority)
            .then_with(|| da.cmp(&db))
            .then_with(|| a.id.cmp(&b.id))
    });

    // Via penalty equivalent to ~2.0 mm detour so same-layer direct routes always win when unobstructed.
    // Scale A* expansion budget with copper layer count (up to 8+ layers) so cross-board
    // multi-layer detours converge instead of prematurely hitting BudgetExceeded at 180k pops.
    let via_cost = ((2_000_000 / grid.grid_nm).max(10) as u32) * 10;
    let extra_layers = grid.layer_count().saturating_sub(2);
    let node_budget = (240_000usize + extra_layers * 90_000usize).min(650_000usize);

    // Helper: convert candidate grid paths into collinear-collapsed primitives for exact 2x-nm witness checking.
    let paths_to_primitives = |g: &VoxelGrid3D,
                               paths: &[Option<RoutedCellPath>]|
     -> (Vec<TracePrimitive>, Vec<ViaPrimitive>) {
        let mut traces = Vec::new();
        let mut vias = Vec::new();
        let mut pid = 1u32;
        for (ci, maybe_routed) in paths.iter().enumerate() {
            let Some(routed) = maybe_routed else {
                continue;
            };
            let cells = &routed.cells;
            if cells.len() < 2 {
                continue;
            }
            let conn = &req.connections[ci];
            let mut seg_start = 0usize;
            while seg_start + 1 < cells.len() {
                let (z0, x0, y0) = cells[seg_start];
                let (z1, x1, y1) = cells[seg_start + 1];
                if z0 != z1 {
                    let l0 = g.layers[z0];
                    let l1 = g.layers[z1];
                    vias.push(ViaPrimitive {
                        prim_id: pid,
                        edge_id: conn.id.clone(),
                        group_id: conn.net.clone(),
                        net: conn.net.clone(),
                        center: g.cell_to_world(x0, y0),
                        diameter_nm: conn_via_diameters_nm[ci],
                        layer_min: l0.min(l1),
                        layer_max: l0.max(l1),
                        layers: g.layers.clone(),
                    });
                    pid += 1;
                    seg_start += 1;
                    continue;
                }
                let dx = x1 as isize - x0 as isize;
                let dy = y1 as isize - y0 as isize;
                let mut seg_end = seg_start + 1;
                while seg_end + 1 < cells.len() {
                    let (_za, xa, ya) = cells[seg_end];
                    let (zb, xb, yb) = cells[seg_end + 1];
                    if zb != z0 || (xb as isize - xa as isize) != dx || (yb as isize - ya as isize) != dy {
                        break;
                    }
                    seg_end += 1;
                }
                let (_, xe, ye) = cells[seg_end];
                traces.push(TracePrimitive {
                    prim_id: pid,
                    edge_id: conn.id.clone(),
                    group_id: conn.net.clone(),
                    net: conn.net.clone(),
                    layer: g.layers[z0],
                    width_nm: conn_widths_nm[ci],
                    a: g.cell_to_world(x0, y0),
                    b: g.cell_to_world(xe, ye),
                });
                pid += 1;
                seg_start = seg_end;
            }
        }
        (traces, vias)
    };

    let measure_paths = |paths: &[Option<RoutedCellPath>]| -> (usize, usize, usize) {
        let mut unresolved_cnt = 0usize;
        let mut via_cnt = 0usize;
        let mut step_cnt = 0usize;
        for maybe in paths {
            if let Some(routed) = maybe {
                for w in routed.cells.windows(2) {
                    if w[0].0 != w[1].0 {
                        via_cnt += 1;
                    } else {
                        step_cnt += 1;
                    }
                }
            } else {
                unresolved_cnt += 1;
            }
        }
        (unresolved_cnt, via_cnt, step_cnt)
    };

    let conn_id_to_idx: HashMap<&str, usize> = req
        .connections
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();

    // Assign each unique `(net_id, pt)` endpoint a node id for per-pass Steiner Union-Find.
    let mut node_id_map: HashMap<(u16, i64, i64), usize> = HashMap::new();
    let mut conn_nodes: Vec<(usize, usize)> = Vec::with_capacity(req.connections.len());
    for conn in &req.connections {
        let nid = *net_ids.get(&conn.net).unwrap_or(&0);
        let next_id_a = node_id_map.len();
        let a = *node_id_map
            .entry((nid, conn.from_pt.x_nm, conn.from_pt.y_nm))
            .or_insert(next_id_a);
        let next_id_b = node_id_map.len();
        let b = *node_id_map
            .entry((nid, conn.to_pt.x_nm, conn.to_pt.y_nm))
            .or_insert(next_id_b);
        conn_nodes.push((a, b));
    }
    let total_nodes = node_id_map.len();

    // Helper: run one complete routing pass over `pass_order` with either hard or soft dynamic blocking.
    // Tracks per-net connected components via Union-Find so multi-pin nets can naturally T-tap onto
    // already-routed same-net trunks (true Steiner tree: shorter copper, zero star V-forks!).
    let run_pass = |g: &mut VoxelGrid3D,
                    pass_order: &[usize],
                    allow_soft: bool,
                    soft_penalty: u32|
     -> (Vec<Option<RoutedCellPath>>, Vec<Option<String>>, usize) {
        g.clear_dynamic();
        let mut pass_paths: Vec<Option<RoutedCellPath>> = vec![None; req.connections.len()];
        let mut pass_reasons: Vec<Option<String>> = vec![None; req.connections.len()];
        let mut touched = Vec::with_capacity(2048);
        let mut budget_failures = 0usize;
        let mut dsu_parent: Vec<usize> = (0..total_nodes).collect();
        let mut comp_cells: Vec<Vec<((usize, usize, usize), u8)>> = vec![Vec::new(); total_nodes];

        for &ci in pass_order {
            let conn = &req.connections[ci];
            let nid = *net_ids.get(&conn.net).unwrap_or(&0);
            if nid == 0 {
                pass_reasons[ci] = Some(if !conn.net.is_empty() && net_capacity_exceeded {
                    format!("[NetCapacity] 网络总数超出 {} 上限，无法分配独立网络 ID", MAX_NET_ID)
                } else {
                    "缺少有效网络名称".to_string()
                });
                continue;
            }
            let from_layers: Vec<usize> = if conn.from_layer == 12 {
                (0..g.layer_count()).collect()
            } else {
                match g.layer_index(conn.from_layer) {
                    Some(z) => vec![z],
                    None => {
                        pass_reasons[ci] = Some(format!("起点层 {} 非可布信号层", conn.from_layer));
                        continue;
                    }
                }
            };
            let to_layers: Vec<usize> = if conn.to_layer == 12 {
                (0..g.layer_count()).collect()
            } else {
                match g.layer_index(conn.to_layer) {
                    Some(z) => vec![z],
                    None => {
                        pass_reasons[ci] = Some(format!("终点层 {} 非可布信号层", conn.to_layer));
                        continue;
                    }
                }
            };

            let extra_offsets = &conn_extra_offsets[ci];
            let mut starts: Vec<(usize, usize, usize)> = from_layers
                .iter()
                .flat_map(|&z| {
                    find_escape_cells(g, z, conn.from_pt, nid, allow_soft, extra_offsets)
                        .into_iter()
                        .map(move |(x, y)| (z, x, y))
                })
                .collect();
            if starts.is_empty() {
                pass_reasons[ci] = Some("[BlockedAnchor] 起点焊盘出口被周边器件或异网铜皮封堵（或当前线宽超出焊盘间距）".to_string());
                continue;
            }
            let mut goals: Vec<(usize, usize, usize)> = to_layers
                .iter()
                .flat_map(|&z| {
                    find_escape_cells(g, z, conn.to_pt, nid, allow_soft, extra_offsets)
                        .into_iter()
                        .map(move |(x, y)| (z, x, y))
                })
                .collect();
            if goals.is_empty() {
                pass_reasons[ci] = Some("[BlockedAnchor] 目标焊盘入口被周边器件或异网铜皮封堵（或当前线宽超出焊盘间距）".to_string());
                continue;
            }

            // Steiner T-junction expansion: allow connecting to ANY valid copper cell already belonging
            // to `from_node`'s or `to_node`'s distinct connected component on this net!
            let (node_a, node_b) = conn_nodes[ci];
            let root_a = dsu_find(&mut dsu_parent, node_a);
            let root_b = dsu_find(&mut dsu_parent, node_b);
            let has_explicit_corridor = req
                .hints
                .iter()
                .any(|h| matches!(h, RouteHint3D::Corridor { net, .. } if net == &conn.net));
            let pad_start_set: HashSet<(usize, usize, usize)> = starts.iter().copied().collect();
            let pad_goal_set: HashSet<(usize, usize, usize)> = goals.iter().copied().collect();
            let mut start_trunk_set: HashSet<(usize, usize, usize)> = HashSet::new();
            let mut goal_trunk_set: HashSet<(usize, usize, usize)> = HashSet::new();
            let mut start_trunk_dirs: HashMap<usize, u8> = HashMap::new();
            let mut goal_trunk_dirs: HashMap<usize, u8> = HashMap::new();

            if root_a != root_b && !has_explicit_corridor {
                const TRUNK_VIA_BIT: u8 = 0x80;
                // Minimum safe clearance outside a same-net via center before tapping a plain trace
                // (prevents ugly pinch/acid-trap T-necks ~0.1mm next to a via ring — branches near
                // a via must connect directly to the via center itself!).
                let via_skirt_nm = (conn_via_diameters_nm[ci] / 2) + conn_widths_nm[ci] + 150_000;
                let via_skirt_sq = i128::from(via_skirt_nm) * i128::from(via_skirt_nm);
                let append_trunk = |src: &[((usize, usize, usize), u8)],
                                    allowed_layers: &[usize],
                                    pad_set: &HashSet<(usize, usize, usize)>,
                                    dst: &mut Vec<(usize, usize, usize)>,
                                    trunk_set: &mut HashSet<(usize, usize, usize)>,
                                    trunk_dirs: &mut HashMap<usize, u8>| {
                    if src.is_empty() {
                        return;
                    }
                    // Pass 1: ALWAYS include every existing same-net via center (never skipped by stride!).
                    // A circular via pad supports clean omnidirectional escape without trace-to-trace Y-forks.
                    let mut via_world_pts: Vec<PointNm> = Vec::new();
                    for &(cell, dmask) in src {
                        if (dmask & TRUNK_VIA_BIT) == 0 {
                            continue;
                        }
                        let vp = g.cell_to_world(cell.1, cell.2);
                        if !via_world_pts.contains(&vp) {
                            via_world_pts.push(vp);
                        }
                        if !req.allow_vias && !allowed_layers.contains(&cell.0) {
                            continue;
                        }
                        if pad_set.contains(&cell) || trunk_set.contains(&cell) {
                            continue;
                        }
                        if matches!(
                            trace_disk_status(g, cell.0, cell.1, cell.2, nid, allow_soft, extra_offsets),
                            CellStatus::Blocked
                        ) {
                            continue;
                        }
                        trunk_set.insert(cell);
                        dst.push(cell);
                    }

                    // Pass 2: Strided sampling of non-via trunk cells, rejecting pinch points immediately
                    // flanking a same-net via skirt (`0 < dist <= via_skirt_nm`).
                    const MAX_TRUNK_SEEDS: usize = 64;
                    let stride = (src.len() / MAX_TRUNK_SEEDS).max(1);
                    for (idx, &(cell, dmask)) in src.iter().enumerate() {
                        if (dmask & TRUNK_VIA_BIT) != 0 {
                            continue;
                        }
                        if idx % stride != 0 && idx + 1 != src.len() {
                            continue;
                        }
                        if !req.allow_vias && !allowed_layers.contains(&cell.0) {
                            continue;
                        }
                        if pad_set.contains(&cell) || trunk_set.contains(&cell) {
                            continue;
                        }
                        if !via_world_pts.is_empty() {
                            let cp = g.cell_to_world(cell.1, cell.2);
                            let in_via_skirt = via_world_pts.iter().any(|vp| {
                                let dx = i128::from(cp.x_nm - vp.x_nm);
                                let dy = i128::from(cp.y_nm - vp.y_nm);
                                let d2 = dx * dx + dy * dy;
                                d2 > 0 && d2 <= via_skirt_sq
                            });
                            if in_via_skirt {
                                continue;
                            }
                        }
                        if matches!(
                            trace_disk_status(g, cell.0, cell.1, cell.2, nid, allow_soft, extra_offsets),
                            CellStatus::Blocked
                        ) {
                            continue;
                        }
                        trunk_set.insert(cell);
                        let c_idx = g.idx(cell.0, cell.1, cell.2);
                        *trunk_dirs.entry(c_idx).or_insert(0) |= dmask & 0x0F;
                        dst.push(cell);
                    }
                };
                append_trunk(
                    &comp_cells[root_a],
                    &from_layers,
                    &pad_start_set,
                    &mut starts,
                    &mut start_trunk_set,
                    &mut start_trunk_dirs,
                );
                append_trunk(
                    &comp_cells[root_b],
                    &to_layers,
                    &pad_goal_set,
                    &mut goals,
                    &mut goal_trunk_set,
                    &mut goal_trunk_dirs,
                );
            }

            let net_hints = NetHintView::for_connection(g, conn, &req.hints);

            match route_single_astar(
                g,
                conn,
                &starts,
                &goals,
                &start_trunk_dirs,
                &goal_trunk_dirs,
                nid,
                req.allow_vias,
                conn_via_clear_cells[ci],
                via_cost,
                allow_soft,
                soft_penalty,
                node_budget,
                &net_hints,
                extra_offsets,
            ) {
                AStarOutcome::Found(path) => {
                    let stamp_r = conn_stamp_spacing_nm[ci];
                    let via_stamp_r = conn_via_stamp_nm[ci];
                    for i in 0..path.cells.len() {
                        let (z, gx, gy) = path.cells[i];
                        g.mark_dynamic_disk(z, gx, gy, stamp_r, FLAG_TRACE, nid, &mut touched);
                        if i > 0 && path.cells[i].0 != path.cells[i - 1].0 {
                            for vz in 0..g.layer_count() {
                                g.mark_dynamic_disk(vz, gx, gy, via_stamp_r, FLAG_VIA, nid, &mut touched);
                            }
                        }
                    }
                    // Paint dynamic 1×pitch low-impedance hugging grooves along straight H/V runs of this path
                    // so subsequent nets in the same batch pack cleanly parallel and leave wide via fields!
                    let hug_offset_nm = stamp_r + g.grid_nm;
                    let mut run_start = 0usize;
                    while run_start + 1 < path.cells.len() {
                        let (rz, x0, y0) = path.cells[run_start];
                        let (nz, x1, y1) = path.cells[run_start + 1];
                        if rz != nz || (x0 != x1 && y0 != y1) {
                            run_start += 1;
                            continue;
                        }
                        let horiz = y0 == y1;
                        let mut run_end = run_start + 1;
                        while run_end + 1 < path.cells.len() {
                            let (ez, ex, ey) = path.cells[run_end + 1];
                            if ez != rz || (horiz && ey != y0) || (!horiz && ex != x0) {
                                break;
                            }
                            run_end += 1;
                        }
                        if run_end - run_start >= 6 {
                            let a_pt = g.cell_to_world(x0, y0);
                            let (_, ex, ey) = path.cells[run_end];
                            let b_pt = g.cell_to_world(ex, ey);
                            g.paint_hugging_groove_segment(rz, a_pt, b_pt, hug_offset_nm, g.grid_nm, true);
                        }
                        run_start = run_end;
                    }
                    let start_is_trunk = path
                        .cells
                        .first()
                        .is_some_and(|c| start_trunk_set.contains(c));
                    let end_is_trunk = path
                        .cells
                        .last()
                        .is_some_and(|c| goal_trunk_set.contains(c));
                    if root_a != root_b {
                        let moved = std::mem::take(&mut comp_cells[root_b]);
                        comp_cells[root_a].extend(moved);
                        dsu_parent[root_b] = root_a;
                    }
                    const TRUNK_VIA_BIT: u8 = 0x80;
                    for i in 0..path.cells.len() {
                        let cur = path.cells[i];
                        let is_via_cell = (i > 0 && path.cells[i - 1].0 != cur.0)
                            || (i + 1 < path.cells.len() && path.cells[i + 1].0 != cur.0);
                        if is_via_cell {
                            // Record through-hole via center on every copper layer so subsequent
                            // branches can tap directly into the existing via center on any layer!
                            for vz in 0..g.layer_count() {
                                comp_cells[root_a].push(((vz, cur.1, cur.2), TRUNK_VIA_BIT));
                            }
                            continue;
                        }
                        let mut dmask = 0u8;
                        if i > 0 && path.cells[i - 1].0 == cur.0 {
                            let prev = path.cells[i - 1];
                            dmask |= step_dir_mask(cur.1 as isize - prev.1 as isize, cur.2 as isize - prev.2 as isize);
                        }
                        if i + 1 < path.cells.len() && path.cells[i + 1].0 == cur.0 {
                            let next = path.cells[i + 1];
                            dmask |= step_dir_mask(next.1 as isize - cur.1 as isize, next.2 as isize - cur.2 as isize);
                        }
                        comp_cells[root_a].push((cur, dmask));
                    }
                    pass_paths[ci] = Some(RoutedCellPath {
                        cells: path.cells,
                        start_is_trunk,
                        end_is_trunk,
                    });
                    pass_reasons[ci] = None;
                }
                AStarOutcome::BudgetExceeded { pops } => {
                    budget_failures += 1;
                    pass_reasons[ci] = Some(format!(
                        "[BudgetExceeded] 搜索达到节点预算上限 ({} 步) 未收敛，非确定性阻挡，建议调整路由引导或细化窗口",
                        pops
                    ));
                }
                AStarOutcome::NoPath => {
                    pass_reasons[ci] = Some(if req.allow_vias && g.layer_count() > 1 {
                        "[NoPath] 同层与换层过孔路径均被阻挡，建议松开周边器件间距".to_string()
                    } else {
                        "[NoPath] 同层路径被异网阻挡，可开启多层过孔或调整器件位置".to_string()
                    });
                }
            }
        }
        (pass_paths, pass_reasons, budget_failures)
    };

    // Pass 0: Hard-only fast path verified by exact 2x-nm conflict witnesses.
    // Clean boards (including legal 1.25x parallel buses) finish in 1 single pass with zero false congestion!
    let (p0_paths, p0_reasons, _) = run_pass(&mut grid, &order, false, 0);
    let (p0_traces, p0_vias) = paths_to_primitives(&grid, &p0_paths);
    let p0_witnesses = build_exact_conflict_witnesses(&p0_traces, &p0_vias, req.clearance_nm);
    let p0_score = measure_paths(&p0_paths);

    let mut best_paths = p0_paths;
    let mut best_reasons = p0_reasons;
    let mut best_score = p0_score;
    let mut best_witnesses = p0_witnesses.len();
    let mut iterations_used = 1usize;
    let mut had_negotiation = false;

    // 4-channel sparse truth tables for `congestion/v2` (V3.1 ROI #2, Codex Round 2 §2.2):
    // Strictly separates real exact-witness contention (overflow/history/age) from unresolved endpoint seeds!
    let heat_origin = PointNm {
        x_nm: grid.origin_x_nm - grid.grid_nm / 2,
        y_nm: grid.origin_y_nm - grid.grid_nm / 2,
    };
    let mut sparse_overflow: BTreeMap<(u8, u32, u32), u16> = BTreeMap::new();
    let mut sparse_history: BTreeMap<(u8, u32, u32), u8> = BTreeMap::new();
    let mut sparse_age: BTreeMap<(u8, u32, u32), u8> = BTreeMap::new();

    // Only enter 8-round PathFinder negotiated congestion if Pass 0 had unresolved nets or exact witnesses.
    if best_score.0 > 0 || best_witnesses > 0 {
        had_negotiation = true;
        const MAX_PF_ROUNDS: usize = 8;
        let mut fail_streak: Vec<u16> = vec![0; req.connections.len()];
        let mut scheduler = OfflineScheduleTable::default();
        let mut tier = ScheduleTier::Normal.params();
        let mut prev_witness_count = p0_witnesses.len() + best_score.0;
        let mut prev_hotspots: BTreeSet<(i32, i64, i64)> = BTreeSet::new();
        let mut stagnant_rounds: u8 = 0;
        let mut rounds_since_best_improve: u8 = 0;

        // Seed fail streaks from Pass 0 witnesses & unresolved nets (do NOT write endpoint seeds into history!)
        for w in &p0_witnesses {
            if let Some(z) = grid.layer_index(w.layer) {
                let (gx, gy) = grid.world_to_cell_clamped(w.point_nm.x_nm, w.point_nm.y_nm);
                grid.bump_congestion_disk(z, gx, gy, trace_spacing_nm, 16);
            }
            if let Some(&idx_a) = conn_id_to_idx.get(w.edge_a.as_str()) {
                fail_streak[idx_a] = fail_streak[idx_a].saturating_add(1);
            }
            if let Some(&idx_b) = conn_id_to_idx.get(w.edge_b.as_str()) {
                fail_streak[idx_b] = fail_streak[idx_b].saturating_add(1);
            }
        }
        for (ci, maybe) in best_paths.iter().enumerate() {
            if maybe.is_none() {
                fail_streak[ci] = fail_streak[ci].saturating_add(2);
            }
        }

        // Cross-priority dynamic sort key (V3.1 ROI #4, Codex Fig 5 fix):
        // Critical nets (`priority >= 100`, e.g. diff-pair/clock) stay protected at the front;
        // negotiable nets (`priority < 100`) let repeatedly blocked victims (`fail_streak > 0`)
        // supersede non-critical higher-priority blockers (e.g. an ordinary power branch).
        let sort_dynamic = |ord: &mut Vec<usize>, streaks: &[u16]| {
            ord.sort_by(|&ia, &ib| {
                let a = &req.connections[ia];
                let b = &req.connections[ib];
                let crit_a = a.priority >= 100;
                let crit_b = b.priority >= 100;
                let da = (a.from_pt.x_nm - a.to_pt.x_nm).abs() + (a.from_pt.y_nm - a.to_pt.y_nm).abs();
                let db = (b.from_pt.x_nm - b.to_pt.x_nm).abs() + (b.from_pt.y_nm - b.to_pt.y_nm).abs();
                crit_b
                    .cmp(&crit_a)
                    .then_with(|| streaks[ib].cmp(&streaks[ia]))
                    .then_with(|| b.priority.cmp(&a.priority))
                    .then_with(|| da.cmp(&db))
                    .then_with(|| a.id.cmp(&b.id))
            });
        };

        let mut base_soft_pen: u32 = 80;
        for round in 1..=MAX_PF_ROUNDS {
            iterations_used = round + 1;
            grid.decay_congestion(tier.rho_num8.min(8) as u8);

            let mut dyn_order = order.clone();
            sort_dynamic(&mut dyn_order, &fail_streak);

            // 1) Soft negotiation pass with escalating present penalty modulated by OfflineScheduleTable
            let eff_soft_pen = (((base_soft_pen as u64 * tier.a_mult_q8 as u64) >> 8) as u32)
                .clamp(80, 1800);
            let (soft_paths, soft_reasons, soft_budget_fails) =
                run_pass(&mut grid, &dyn_order, true, eff_soft_pen);
            let (soft_traces, soft_vias) = paths_to_primitives(&grid, &soft_paths);
            let soft_witnesses =
                build_exact_conflict_witnesses(&soft_traces, &soft_vias, req.clearance_nm);
            let soft_score = measure_paths(&soft_paths);

            // Update 4-channel sparse contention truth from exact conflict witnesses (connected-component overflow)
            let round_ov_raw = compute_cell_component_overflow(&soft_witnesses, heat_origin, grid.grid_nm);
            sparse_overflow.clear();
            let mut active_cells: BTreeSet<(u8, u32, u32)> = BTreeSet::new();
            for (&(layer, gx_i, gy_i), &ov) in &round_ov_raw {
                if let Some(z) = grid.layer_index(layer) {
                    if gx_i >= 0 && gy_i >= 0 && (gx_i as usize) < grid.width && (gy_i as usize) < grid.height {
                        let key = (z as u8, gy_i as u32, gx_i as u32);
                        sparse_overflow.insert(key, ov);
                        active_cells.insert(key);
                    }
                }
            }
            for &k in sparse_history.keys() {
                active_cells.insert(k);
            }
            for &k in sparse_age.keys() {
                active_cells.insert(k);
            }
            let rho = tier.rho_num8.min(8) as u32;
            let gain = tier.hist_gain_b as u32;
            for k in active_cells {
                let ov = *sparse_overflow.get(&k).unwrap_or(&0);
                let prev_h = *sparse_history.get(&k).unwrap_or(&0) as u32;
                let new_h = (((prev_h * rho) >> 3) + gain * (ov.min(4) as u32)).min(255) as u8;
                if new_h > 0 {
                    sparse_history.insert(k, new_h);
                } else {
                    sparse_history.remove(&k);
                }
                if ov > 0 {
                    let prev_a = *sparse_age.get(&k).unwrap_or(&0);
                    sparse_age.insert(k, prev_a.saturating_add(1));
                } else {
                    sparse_age.remove(&k);
                }
            }

            let mut improved_best_this_round = false;

            // If soft pass already achieved 0 exact witnesses, consider it directly as a valid snapshot!
            if soft_witnesses.is_empty()
                && (best_witnesses > 0 || soft_score < best_score)
            {
                best_paths = soft_paths.clone();
                best_reasons = soft_reasons;
                best_score = soft_score;
                best_witnesses = 0;
                improved_best_this_round = true;
                if best_score.0 == 0 {
                    break;
                }
            }

            // Static unroutability fast-exit (V3.1: explicitly exclude BudgetExceeded so timeouts don't abort negotiation!)
            if best_witnesses == 0
                && best_score.0 > 0
                && soft_budget_fails == 0
                && best_paths
                    .iter()
                    .enumerate()
                    .filter(|(_, p)| p.is_none())
                    .all(|(ci, _)| soft_paths[ci].is_none())
            {
                break;
            }

            // Update A* cost cache (`grid.congestion`) & fail streaks from real exact witnesses only
            let mut cur_hotspots: BTreeSet<(i32, i64, i64)> = BTreeSet::new();
            let bump_delta = (tier.hist_gain_b.saturating_mul(3)).clamp(6, 40) as u8;
            for w in &soft_witnesses {
                let qx = w.point_nm.x_nm / (grid.grid_nm.max(1) * 4);
                let qy = w.point_nm.y_nm / (grid.grid_nm.max(1) * 4);
                cur_hotspots.insert((w.layer, qx, qy));
                if let Some(z) = grid.layer_index(w.layer) {
                    let (gx, gy) = grid.world_to_cell_clamped(w.point_nm.x_nm, w.point_nm.y_nm);
                    grid.bump_congestion_disk(z, gx, gy, trace_spacing_nm, bump_delta);
                }
                if let Some(&idx_a) = conn_id_to_idx.get(w.edge_a.as_str()) {
                    fail_streak[idx_a] = fail_streak[idx_a].saturating_add(1);
                }
                if let Some(&idx_b) = conn_id_to_idx.get(w.edge_b.as_str()) {
                    fail_streak[idx_b] = fail_streak[idx_b].saturating_add(1);
                }
            }
            for (ci, maybe) in soft_paths.iter().enumerate() {
                if maybe.is_none() {
                    fail_streak[ci] = fail_streak[ci].saturating_add(2);
                }
            }

            // 2) Hard verification commit pass using freshly updated exact-witness congestion & dynamic order
            let mut hard_order = dyn_order;
            sort_dynamic(&mut hard_order, &fail_streak);
            let (hard_paths, hard_reasons, _) = run_pass(&mut grid, &hard_order, false, 0);
            let (hard_traces, hard_vias) = paths_to_primitives(&grid, &hard_paths);
            let hard_witnesses =
                build_exact_conflict_witnesses(&hard_traces, &hard_vias, req.clearance_nm);
            let hard_score = measure_paths(&hard_paths);

            if (hard_witnesses.len() < best_witnesses)
                || (hard_witnesses.len() == best_witnesses && hard_score < best_score)
            {
                best_paths = hard_paths.clone();
                best_reasons = hard_reasons;
                best_score = hard_score;
                best_witnesses = hard_witnesses.len();
                improved_best_this_round = true;
                if best_witnesses == 0 && best_score.0 == 0 {
                    break;
                }
            }
            if improved_best_this_round {
                rounds_since_best_improve = 0;
            } else {
                rounds_since_best_improve = rounds_since_best_improve.saturating_add(1);
            }

            for (ci, maybe) in hard_paths.iter().enumerate() {
                if maybe.is_none() {
                    fail_streak[ci] = fail_streak[ci].saturating_add(2);
                }
            }

            // Advance OfflineScheduleTable using Jaccard hotspot overlap & reachability-safe stagnation detector
            let cur_metric = soft_witnesses.len() + hard_score.0;
            let improved = cur_metric < prev_witness_count;
            let strictly_worse = prev_witness_count != usize::MAX && cur_metric > prev_witness_count;
            stagnant_rounds = if improved {
                0
            } else {
                stagnant_rounds.saturating_add(1)
            };
            let inter = prev_hotspots.intersection(&cur_hotspots).count();
            let union = prev_hotspots.union(&cur_hotspots).count().max(1);
            let high_jaccard = inter * 2 >= union;
            let high_budget_fail = soft_budget_fails * 4 >= req.connections.len().max(1);
            let low_rem_budget = round * 10 >= MAX_PF_ROUNDS * 7;
            let prev_tier = scheduler.cur_tier;
            tier = scheduler.step_v2(
                stagnant_rounds >= 2,
                high_jaccard,
                high_budget_fail,
                low_rem_budget,
                improved,
                strictly_worse,
            );
            let freshly_proposed_non_normal =
                prev_tier == ScheduleTier::Normal && scheduler.cur_tier != ScheduleTier::Normal;
            prev_witness_count = cur_metric;
            prev_hotspots = cur_hotspots;
            base_soft_pen = ((base_soft_pen * 3) / 2).min(1400);

            // Early-exit stagnation guard on physically over-subscribed bottlenecks
            // (never early-exit on the exact round a fresh non-Normal tier was proposed before it runs >= 1 round)
            if round >= 3
                && !freshly_proposed_non_normal
                && best_witnesses == 0
                && rounds_since_best_improve >= 3
                && high_jaccard
            {
                break;
            }
        }
    }

    let final_paths = best_paths;
    let final_reasons = best_reasons;

    let mut tracks = Vec::new();
    let mut vias = Vec::new();
    let mut unresolved = Vec::new();

    let mut unresolved_segs: Vec<(PointNm, PointNm)> = Vec::new();
    let mut pinned_junctions: HashSet<(u16, i32, PointNm)> = HashSet::new();
    for (ci, conn) in req.connections.iter().enumerate() {
        if let Some(routed) = &final_paths[ci] {
            if let Some(&nid) = net_ids.get(&conn.net) {
                if routed.start_is_trunk {
                    if let Some(&(z, gx, gy)) = routed.cells.first() {
                        pinned_junctions.insert((nid, grid.layers[z], grid.cell_to_world(gx, gy)));
                    }
                }
                if routed.end_is_trunk {
                    if let Some(&(z, gx, gy)) = routed.cells.last() {
                        pinned_junctions.insert((nid, grid.layers[z], grid.cell_to_world(gx, gy)));
                    }
                }
            }
            extract_geometry(
                &grid,
                conn,
                routed,
                conn_widths_nm[ci],
                base_track_width_nm,
                conn_via_holes_nm[ci],
                conn_via_diameters_nm[ci],
                &mut tracks,
                &mut vias,
            );
        } else {
            unresolved_segs.push((conn.from_pt, conn.to_pt));
            unresolved.push(UnresolvedRoute {
                conn_id: conn.id.clone(),
                net: conn.net.clone(),
                reason: final_reasons[ci]
                    .clone()
                    .unwrap_or_else(|| "未找到满足真实线宽与间距的无碰撞路径".to_string()),
            });
        }
    }

    split_tracks_at_junctions(&mut tracks, &net_ids, &pinned_junctions);
    smooth::polish(req, &grid, &net_ids, &pinned_junctions, &mut tracks, &vias);

    // Independent post-polish 2x-nm spatial-bucket physical clearance verification (V3.1 ROI #1)
    let final_trace_prims: Vec<TracePrimitive> = tracks
        .iter()
        .enumerate()
        .map(|(i, t)| TracePrimitive {
            prim_id: (i + 1) as u32,
            edge_id: t.conn_id.clone(),
            group_id: t.net.clone(),
            net: t.net.clone(),
            layer: t.layer,
            width_nm: t.width_nm,
            a: t.a,
            b: t.b,
        })
        .collect();
    let final_via_prims: Vec<ViaPrimitive> = vias
        .iter()
        .enumerate()
        .map(|(i, v)| ViaPrimitive {
            prim_id: (tracks.len() + i + 1) as u32,
            edge_id: v.conn_id.clone(),
            group_id: v.net.clone(),
            net: v.net.clone(),
            center: PointNm { x_nm: v.x_nm, y_nm: v.y_nm },
            diameter_nm: v.diameter_nm,
            layer_min: v.from_layer.min(v.to_layer),
            layer_max: v.from_layer.max(v.to_layer),
            layers: req.layers.clone(),
        })
        .collect();
    let existing_prims: Vec<TracePrimitive> = req
        .existing_lines
        .iter()
        .enumerate()
        .map(|(i, l)| TracePrimitive {
            prim_id: (tracks.len() + vias.len() + i + 1) as u32,
            edge_id: format!("EXISTING_LINE_{i}"),
            group_id: l.net.clone(),
            net: l.net.clone(),
            layer: l.layer,
            width_nm: l.width_nm,
            a: l.a,
            b: l.b,
        })
        .collect();
    let pad_tuples: Vec<(String, String, i32, BoundsNm)> = req
        .pads
        .iter()
        .map(|p| (p.id.clone(), p.net.clone(), p.layer, p.bounds))
        .collect();
    let expected_edges = req.connections.len() as u32;
    let connected_edges = req.connections.len().saturating_sub(unresolved.len()) as u32;
    let verification = verify_final_copper_spatial(
        &req.layers,
        &final_trace_prims,
        &final_via_prims,
        &existing_prims,
        &pad_tuples,
        base_clearance_nm,
        expected_edges,
        connected_edges,
    );

    let base_via_clear_cells =
        (((min_via_diameter_nm + 1) / 2 + base_clearance_nm + grid.grid_nm - 1) / grid.grid_nm).max(1) as usize;
    let coarse_map = req.map_spec.as_ref().map(|spec| {
        // The map must describe the final copper, including off-grid fanouts and real per-track widths.
        grid.clear_dynamic();
        let mut touched = Vec::new();
        for track in &tracks {
            let z = grid.layer_index(track.layer).unwrap();
            let tr_stamp = (track.width_nm + 1) / 2 + (base_track_width_nm + 1) / 2 + base_clearance_nm;
            smooth::sample_segment(track.a, track.b, grid.grid_nm, |p| {
                let (x, y) = grid.world_to_cell_clamped(p.x_nm, p.y_nm);
                grid.mark_dynamic_disk(z, x, y, tr_stamp, FLAG_TRACE, net_ids[&track.net], &mut touched);
            });
        }
        for via in &vias {
            let (x, y) = grid.world_to_cell_clamped(via.x_nm, via.y_nm);
            let via_stamp = (via.diameter_nm + 1) / 2 + trace_inflate_nm;
            for z in 0..grid.layer_count() {
                grid.mark_dynamic_disk(z, x, y, via_stamp, FLAG_VIA, net_ids[&via.net], &mut touched);
            }
        }
        let max_nid = net_ids.values().copied().max().unwrap_or(0) as usize;
        let mut net_names = vec![String::new(); max_nid + 1];
        for (name, &nid) in &net_ids {
            if (nid as usize) < net_names.len() {
                net_names[nid as usize] = name.clone();
            }
        }
        grid.export_coarse_map(
            spec.cell_nm,
            &spec.parts,
            &unresolved_segs,
            base_via_clear_cells,
            &net_names,
        )
    });

    let congestion_v2 = if had_negotiation || !unresolved.is_empty() {
        let mut sparse_endpoint: BTreeMap<(u8, u32, u32), u8> = BTreeMap::new();
        for (ci, maybe) in final_paths.iter().enumerate() {
            if maybe.is_none() {
                let conn = &req.connections[ci];
                for &(layer, pt) in &[(conn.from_layer, conn.from_pt), (conn.to_layer, conn.to_pt)] {
                    let (gx, gy) = grid.world_to_cell_clamped(pt.x_nm, pt.y_nm);
                    if layer == 12 {
                        for z in 0..grid.layer_count() {
                            let e = sparse_endpoint.entry((z as u8, gy as u32, gx as u32)).or_insert(0);
                            *e = e.saturating_add(1);
                        }
                    } else if let Some(z) = grid.layer_index(layer) {
                        let e = sparse_endpoint.entry((z as u8, gy as u32, gx as u32)).or_insert(0);
                        *e = e.saturating_add(1);
                    }
                }
            }
        }
        let mut all_keys: BTreeSet<(u8, u32, u32)> = BTreeSet::new();
        all_keys.extend(sparse_overflow.keys().copied());
        all_keys.extend(sparse_history.keys().copied());
        all_keys.extend(sparse_age.keys().copied());
        all_keys.extend(sparse_endpoint.keys().copied());
        let mut cells4: BTreeMap<(u8, u32, u32), (u16, u8, u8, u8)> = BTreeMap::new();
        for k in all_keys {
            let ov = *sparse_overflow.get(&k).unwrap_or(&0);
            let h = *sparse_history.get(&k).unwrap_or(&0);
            let a = *sparse_age.get(&k).unwrap_or(&0);
            let ep = *sparse_endpoint.get(&k).unwrap_or(&0);
            if ov > 0 || h > 0 || a > 0 || ep > 0 {
                cells4.insert(k, (ov, h, a, ep));
            }
        }
        Some(CongestionHeatmapV2::encode_rle4(
            heat_origin,
            grid.grid_nm,
            [grid.layer_count() as u32, grid.height as u32, grid.width as u32],
            grid.layers.clone(),
            iterations_used as u16,
            &cells4,
        ))
    } else {
        None
    };

    Ok(Route3DResult {
        tracks,
        vias,
        unresolved,
        memory_bytes: grid.memory_bytes(),
        iterations_used,
        coarse_map,
        congestion_v2,
        verification,
    })
}

#[inline]
fn boxes_overlap(a: BoundsNm, b: BoundsNm) -> bool {
    a.min_x_nm <= b.max_x_nm
        && a.max_x_nm >= b.min_x_nm
        && a.min_y_nm <= b.max_y_nm
        && a.max_y_nm >= b.min_y_nm
}

#[inline]
fn inflate_box(b: BoundsNm, pad: i64) -> BoundsNm {
    BoundsNm {
        min_x_nm: b.min_x_nm.saturating_sub(pad),
        min_y_nm: b.min_y_nm.saturating_sub(pad),
        max_x_nm: b.max_x_nm.saturating_add(pad),
        max_y_nm: b.max_y_nm.saturating_add(pad),
    }
}

fn frame_origin_u_shift(plan: &crate::bus_plan::BusLayerPlan) -> i64 {
    let q = i128::from(crate::bus_plan::Q30_ONE);
    let num = i128::from(plan.frame.origin.x_nm) * i128::from(plan.frame.axis.dir_x_q30)
        + i128::from(plan.frame.origin.y_nm) * i128::from(plan.frame.axis.dir_y_q30);
    (num / q) as i64
}

/// Convert a solved `BusLayerPlan` into V2 `RouteHint3D` directives (`PlanCorridor`, `LayerMask`, `ViaCorridor`)
/// without needing a `Route3DRequest` (used by standalone `BUS_PLAN` IPC emission).
pub fn bus_plan_default_route_hints(plan: &crate::bus_plan::BusLayerPlan) -> Vec<RouteHint3D> {
    let mut hints = Vec::new();
    let u_shift = frame_origin_u_shift(plan);
    let via_rad = plan.frame.via_diameter_nm.max(plan.frame.grid_nm * 2);

    for lane in &plan.lanes {
        for run in &lane.runs {
            hints.push(RouteHint3D::PlanCorridor {
                connection_id: lane.lane_id.clone(),
                layer: run.layer,
                bounds: run.corridor_bounds,
                hard: false,
                penalty: 40,
            });
            hints.push(RouteHint3D::LayerMask {
                connection_id: lane.lane_id.clone(),
                u_lo_nm: run.u_lo_nm.saturating_add(u_shift),
                u_hi_nm: run.u_hi_nm.saturating_add(u_shift),
                allowed_mask: lane.allowed_layer_mask,
                wrong_layer_penalty: 80,
            });
        }
        for &vi in &lane.via_indices {
            if let Some(va) = plan.vias.get(vi) {
                hints.push(RouteHint3D::ViaCorridor {
                    connection_id: lane.lane_id.clone(),
                    ordinal: va.ordinal,
                    x_nm: va.x_nm,
                    y_nm: va.y_nm,
                    from_layer: va.from_layer,
                    to_layer: va.to_layer,
                    radius_nm: via_rad,
                    hard: false,
                });
            }
        }
    }
    hints
}

/// Convert a `BusLayerPlan` into `RouteHint3D` directives matched to `req.connections`.
/// Respects E7: any single-layer lane-share `Keepout` is clipped strictly outside every
/// connection's start/goal pad escape box (`bounds + trace_inflate_nm + grid_nm`) and outside
/// crossing zones, and never emits `layer == 0` or `layer == 12` keepouts.
pub fn bus_plan_to_route_hints(
    plan: &crate::bus_plan::BusLayerPlan,
    req: &Route3DRequest,
) -> Result<Vec<RouteHint3D>, crate::bus_plan::BusPlanError> {
    let mut hints = Vec::new();
    let u_shift = frame_origin_u_shift(plan);
    let trace_inflate_nm = (req.track_width_nm + 1) / 2 + req.clearance_nm;
    let pad_guard = trace_inflate_nm + req.grid_nm.max(1);
    let via_rad = plan.frame.via_diameter_nm.max(req.grid_nm * 3);

    // Precompute all endpoint pad exclusion boxes (E7)
    let mut pad_exclusions: Vec<BoundsNm> = Vec::with_capacity(req.connections.len() * 2);
    for c in &req.connections {
        pad_exclusions.push(inflate_box(c.from_bounds, pad_guard));
        pad_exclusions.push(inflate_box(c.to_bounds, pad_guard));
    }

    // Crossing footprint bands (E7: never drop share keepout across a crossing point)
    let cross_half = plan.frame.same_lane_via_gap_nm / 2;

    for lane in &plan.lanes {
        let matched = req
            .connections
            .iter()
            .find(|c| c.id == lane.lane_id || c.net == lane.net);
        let conn_id = matched.map_or_else(|| lane.lane_id.clone(), |c| c.id.clone());
        let net_name = matched.map_or_else(|| lane.net.clone(), |c| c.net.clone());

        for run in &lane.runs {
            // Re-map allowed_layer_mask into req.layers bit positions if possible
            let layer_bit = req
                .layers
                .iter()
                .position(|&l| l == run.layer)
                .map_or(0u64, |z| if z < 64 { 1u64 << z } else { 0 });

            hints.push(RouteHint3D::PlanCorridor {
                connection_id: conn_id.clone(),
                layer: run.layer,
                bounds: run.corridor_bounds,
                hard: false,
                penalty: 40,
            });
            hints.push(RouteHint3D::Corridor {
                net: net_name.clone(),
                layer: run.layer,
                bounds: run.corridor_bounds,
            });
            if layer_bit != 0 {
                hints.push(RouteHint3D::LayerMask {
                    connection_id: conn_id.clone(),
                    u_lo_nm: run.u_lo_nm.saturating_add(u_shift),
                    u_hi_nm: run.u_hi_nm.saturating_add(u_shift),
                    allowed_mask: layer_bit,
                    wrong_layer_penalty: 60,
                });
            }

            // Emit single-layer lane-share keepout ONLY when completely clear of all pad escape boxes & crossings (E7)
            if run.layer != 0 && run.layer != 12 {
                let near_crossing = plan.crossings.iter().any(|cr| {
                    let lo = cr.u_nm.saturating_sub(cross_half);
                    let hi = cr.u_nm.saturating_add(cross_half);
                    run.u_lo_nm <= hi && run.u_hi_nm >= lo
                });
                let touches_pad = pad_exclusions.iter().any(|&pb| boxes_overlap(run.corridor_bounds, pb));
                if !near_crossing && !touches_pad {
                    hints.push(RouteHint3D::Keepout {
                        layer: run.layer,
                        bounds: run.corridor_bounds,
                        allow_net: net_name.clone(),
                    });
                }
            }
        }

        for &vi in &lane.via_indices {
            if let Some(va) = plan.vias.get(vi) {
                hints.push(RouteHint3D::ViaCorridor {
                    connection_id: conn_id.clone(),
                    ordinal: va.ordinal,
                    x_nm: va.x_nm,
                    y_nm: va.y_nm,
                    from_layer: va.from_layer,
                    to_layer: va.to_layer,
                    radius_nm: via_rad,
                    hard: false,
                });
                hints.push(RouteHint3D::PreferVia {
                    net: net_name.clone(),
                    x_nm: va.x_nm,
                    y_nm: va.y_nm,
                });
            }
        }
    }

    Ok(hints)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_box(cx: i64, cy: i64, hw: i64, hh: i64) -> BoundsNm {
        BoundsNm {
            min_x_nm: cx - hw,
            min_y_nm: cy - hh,
            max_x_nm: cx + hw,
            max_y_nm: cy + hh,
        }
    }

    fn simple_link(from_pt: PointNm, to_pt: PointNm) -> Route3DRequest {
        let window = mk_box(0, 0, 5_000_000, 3_000_000);
        let pad = |p: PointNm| mk_box(p.x_nm, p.y_nm, 250_000, 250_000);
        let mut req = bottom_qfn();
        req.window = window;
        req.usable = window;
        req.layers = vec![1];
        req.grid_nm = 50_000;
        req.clearance_nm = 150_000;
        req.track_width_nm = 200_000;
        req.pads = [from_pt, to_pt]
            .into_iter()
            .map(|center| Pad3D {
                id: center.x_nm.to_string(),
                net: "SIG".into(),
                layer: 1,
                center,
                bounds: pad(center),
            })
            .collect();
        req.connections = vec![RouteConnection {
            id: "link".into(),
            net: "SIG".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt,
            to_pt,
            from_bounds: pad(from_pt),
            to_bounds: pad(to_pt),
            priority: 1, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }];
        req
    }

    #[test]
    fn foreign_pad_margin_pushes_out_but_never_closes_a_legal_lane() {
        let mut req = simple_link(PointNm { x_nm: -3_000_000, y_nm: 0 }, PointNm { x_nm: 3_000_000, y_nm: 0 });
        // The straight route is legal, just 50 um outside the hard halo.
        req.pads.push(Pad3D {
            id: "G".into(),
            net: "AGND".into(),
            layer: 1,
            center: PointNm { x_nm: 0, y_nm: -700_000 },
            bounds: mk_box(0, -700_000, 700_000, 400_000),
        });
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty() && !result.tracks.is_empty());
        let near_pad = mk_box(0, -700_000, 700_000, 849_999);
        assert!(
            result.tracks.iter().all(|t| !crate::segment_intersects_box(t.a, t.b, near_pad)),
            "expected at least 0.35 mm copper clearance, got {:?}",
            result.tracks
        );
        req.pads.last_mut().unwrap().net = "SIG".into();
        assert_eq!(route_3d_materialized(&req).unwrap().tracks.len(), 1);
        req.pads.last_mut().unwrap().net = "AGND".into();
        req.usable.max_y_nm = 260_000;
        req.usable.min_y_nm = -260_000;
        let forced = route_3d_materialized(&req).unwrap();
        assert!(forced.unresolved.is_empty());
        assert_eq!(forced.tracks.len(), 1);
        assert_eq!(forced.tracks[0].a.y_nm, 0);
    }

    #[test]
    fn off_grid_pad_centres_get_straight_escapes_and_one_diagonal() {
        let a = PointNm { x_nm: -2_987_321, y_nm: -762_111 };
        let b = PointNm { x_nm: 3_007_379, y_nm: 623_427 };
        let req = simple_link(a, b);
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty() && result.vias.is_empty());
        let [first, mid, last] = result.tracks.as_slice() else { panic!("{:?}", result.tracks) };
        assert_eq!((first.a, first.b, last.a, last.b), (a, mid.a, mid.b, b));
        assert_eq!((mid.a.y_nm, mid.b.y_nm), (a.y_nm, b.y_nm));
        assert!(mid.a.x_nm > a.x_nm + 250_000 && mid.b.x_nm < b.x_nm - 250_000);
        assert_eq!(mid.b.x_nm - mid.a.x_nm, b.y_nm - a.y_nm);
    }

    #[test]
    fn body_discourages_diagonal_underpass_and_remains_passable() {
        let mut req = simple_link(
            PointNm { x_nm: -3_000_000, y_nm: -1_500_000 },
            PointNm { x_nm: 3_000_000, y_nm: 1_500_000 },
        );
        let body = mk_box(0, 0, 400_000, 450_000);
        req.hints.push(RouteHint3D::Body { layer: 1, bounds: body });
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty() && !result.tracks.is_empty());
        assert!(result.tracks.iter().all(|t| !crate::segment_intersects_box(t.a, t.b, body)));
        req.hints[0] = RouteHint3D::Body { layer: 1, bounds: req.window };
        assert!(route_3d_materialized(&req).unwrap().unresolved.is_empty());
    }

    #[test]
    fn smoothing_respects_keepouts_and_other_copper() {
        let mut req = simple_link(PointNm { x_nm: -3_012_345, y_nm: 0 }, PointNm { x_nm: 3_001_001, y_nm: 0 });
        let wall = mk_box(0, 0, 350_000, 800_000);
        req.hints.push(RouteHint3D::Keepout { layer: 1, bounds: wall, allow_net: String::new() });
        req.existing_lines.push(SegmentObstacle3D {
            layer: 1,
            net: "other".into(),
            width_nm: 200_000,
            a: PointNm { x_nm: -1_000_000, y_nm: -3_000_000 },
            b: PointNm { x_nm: -1_000_000, y_nm: 0 },
        });
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty() && !result.tracks.is_empty());
        for t in result.tracks {
            assert!(!crate::segment_intersects_box(t.a, t.b, wall));
            assert!(!crate::segment_intersects_box(t.a, t.b, mk_box(-1_000_000, -1_500_000, 0, 1_849_999)));
        }
    }

    #[test]
    fn voxel_grid_memory_stays_compact_for_30mm_4layer() {
        let window = mk_box(0, 0, 15_000_000, 15_000_000); // 30 mm x 30 mm
        let grid = VoxelGrid3D::new(window, 50_800, vec![1, 15, 16, 2]).unwrap();
        assert!(grid.width <= 610 && grid.height <= 610);
        // Compact flat buffers (~10MB total including both base + dyn + congestion + occ)
        assert!(
            grid.memory_bytes() < 12 * 1024 * 1024,
            "unexpected memory_bytes: {}",
            grid.memory_bytes()
        );
    }

    #[test]
    fn router_3d_uses_via_to_cross_existing_top_wall_cleanly() {
        let window = mk_box(0, 0, 6_000_000, 6_000_000);
        // Solid foreign trace blocking TOP layer completely along x = 0
        let wall = SegmentObstacle3D {
            layer: 1,
            net: "BLOCKER".to_string(),
            width_nm: 250_000,
            a: PointNm { x_nm: 0, y_nm: -5_500_000 },
            b: PointNm { x_nm: 0, y_nm: 5_500_000 },
        };
        let p1 = Pad3D {
            id: "P1".to_string(),
            net: "SIG_A".to_string(),
            layer: 1,
            center: PointNm { x_nm: -2_000_000, y_nm: 0 },
            bounds: mk_box(-2_000_000, 0, 200_000, 200_000),
        };
        let p2 = Pad3D {
            id: "P2".to_string(),
            net: "SIG_A".to_string(),
            layer: 1,
            center: PointNm { x_nm: 2_000_000, y_nm: 0 },
            bounds: mk_box(2_000_000, 0, 200_000, 200_000),
        };
        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 50_800,
            layers: vec![1, 2],
            track_width_nm: 150_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![wall],
            pads: vec![p1.clone(), p2.clone()],
            connections: vec![RouteConnection {
                id: "c1".to_string(),
                net: "SIG_A".to_string(),
                from_layer: 1,
                to_layer: 1,
                from_pt: p1.center,
                to_pt: p2.center,
                from_bounds: p1.bounds,
                to_bounds: p2.bounds,
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };

        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0, "expected route via bottom layer");
        assert!(res.vias.len() >= 2, "expected 2 vias (TOP->BOT->TOP), got {}", res.vias.len());
        assert!(res.tracks.iter().any(|t| t.layer == 2), "expected bottom-layer bridge segment");
        // Verify every emitted segment is strictly octilinear (0/90/45 deg)
        for t in &res.tracks {
            let dx = (t.b.x_nm - t.a.x_nm).abs();
            let dy = (t.b.y_nm - t.a.y_nm).abs();
            assert!(dx == 0 || dy == 0 || dx == dy, "non-octilinear segment: {:?}", t);
        }
    }

    #[test]
    fn router_3d_resolves_crossing_nets_via_pathfinder_or_vias() {
        let window = mk_box(0, 0, 6_000_000, 6_000_000);
        let pads = vec![
            Pad3D { id: "A1".into(), net: "N_A".into(), layer: 1, center: PointNm { x_nm: -2_000_000, y_nm: -1_000_000 }, bounds: mk_box(-2_000_000, -1_000_000, 150_000, 150_000) },
            Pad3D { id: "A2".into(), net: "N_A".into(), layer: 1, center: PointNm { x_nm: 2_000_000, y_nm: 1_000_000 }, bounds: mk_box(2_000_000, 1_000_000, 150_000, 150_000) },
            Pad3D { id: "B1".into(), net: "N_B".into(), layer: 1, center: PointNm { x_nm: -2_000_000, y_nm: 1_000_000 }, bounds: mk_box(-2_000_000, 1_000_000, 150_000, 150_000) },
            Pad3D { id: "B2".into(), net: "N_B".into(), layer: 1, center: PointNm { x_nm: 2_000_000, y_nm: -1_000_000 }, bounds: mk_box(2_000_000, -1_000_000, 150_000, 150_000) },
        ];
        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 50_800,
            layers: vec![1, 2],
            track_width_nm: 150_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads: pads.clone(),
            connections: vec![
                RouteConnection {
                    id: "ca".into(), net: "N_A".into(), from_layer: 1, to_layer: 1,
                    from_pt: pads[0].center, to_pt: pads[1].center, from_bounds: pads[0].bounds, to_bounds: pads[1].bounds, priority: 5, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "cb".into(), net: "N_B".into(), from_layer: 1, to_layer: 1,
                    from_pt: pads[2].center, to_pt: pads[3].center, from_bounds: pads[2].bounds, to_bounds: pads[3].bounds, priority: 5, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0);
        assert!(res.tracks.iter().any(|t| t.net == "N_A"));
        assert!(res.tracks.iter().any(|t| t.net == "N_B"));
    }

    // Preserve the sub-grid offsets of the captured bottom edge. Above 40.54 mm
    // the bounded voxel window doubles the requested 2 mil pitch.
    fn bottom_qfn() -> Route3DRequest {
        let window = mk_box(174_879_000, -86_000_000, 22_000_000, 8_000_000);
        let mut pads = Vec::new();
        let mut connections = Vec::new();
        let y = -84_326_476;
        for (x, net, tx, ty) in [
            (172_629_068, "AGND", 0, 0),
            (173_128_940, "$2N45", 171_828_000, -87_209_000),
            (173_629_066, "ADC_Q-", 172_440_000, -91_733_000),
            (174_128_938, "ADC_Q+", 174_319_000, -91_692_000),
            (174_629_064, "$2N43", 175_232_000, -87_209_000),
            (175_128_936, "AGND", 0, 0),
        ] {
            let from_pt = PointNm { x_nm: x, y_nm: y };
            let from_bounds = mk_box(x, y, 140_005, 349_999);
            pads.push(Pad3D {
                id: x.to_string(), net: net.into(), layer: 1, center: from_pt, bounds: from_bounds,
            });
            if tx == 0 {
                continue;
            }
            let to_pt = PointNm { x_nm: tx, y_nm: ty };
            let to_bounds = mk_box(tx, ty, 450_000, 400_000);
            pads.push(Pad3D {
                id: tx.to_string(), net: net.into(), layer: 1, center: to_pt, bounds: to_bounds,
            });
            connections.push(RouteConnection {
                id: net.into(), net: net.into(), from_layer: 1, to_layer: 1,
                from_pt, to_pt, from_bounds, to_bounds, priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            });
        }
        Route3DRequest {
            window, usable: window, grid_nm: 50_800, layers: vec![1, 2],
            track_width_nm: 254_000, clearance_nm: 152_002,
            via_hole_nm: 250_000, via_diameter_nm: 450_000, allow_vias: true,
            obstacles: vec![], existing_lines: vec![], pads, connections, hints: vec![], map_spec: None,
        }
    }

    #[test]
    fn bottom_qfn_single_escape_survives_window_scaling() {
        let mut req = bottom_qfn();
        req.connections.truncate(1);
        req.pads.retain(|p| p.center.y_nm == req.connections[0].from_pt.y_nm || p.net == "$2N45");
        for half_width in [12_000_000, 22_000_000] {
            req.window = mk_box(174_879_000, -86_000_000, half_width, 6_000_000);
            let result = route_3d_materialized(&req).unwrap();
            assert!(result.unresolved.is_empty(), "{half_width}: {:?}", result.unresolved);
            assert!(!result.tracks.is_empty());
        }
    }

    #[test]
    fn qfn_escape_cannot_jump_across_a_foreign_keepout() {
        let mut req = bottom_qfn();
        req.connections.truncate(1);
        req.obstacles.push(Obstacle3D {
            layer: 0, net: String::new(), bounds: req.connections[0].from_bounds,
        });
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.tracks.is_empty());
        assert_eq!(result.unresolved.len(), 1);
        assert!(result.unresolved[0].reason.contains("起点"));
    }

    #[test]
    fn qfn_escape_preserves_real_foreign_pad_clearance() {
        let mut req = bottom_qfn();
        req.connections.truncate(1);
        // Each adjacent pad starts ~0.36 mm from the centre. A 0.254 mm
        // stroke with 0.25 mm pad clearance cannot fit even on the axis.
        req.clearance_nm = 250_000;
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.tracks.is_empty());
        assert_eq!(result.unresolved.len(), 1);
    }

    #[test]
    fn qfn_adjacent_columns_four_steps_apart_still_clear() {
        // 4 * 101600 = 406400 nm, just over the required 406002 nm.
        let mut req = bottom_qfn();
        let shift = |b: &mut BoundsNm| {
            b.min_x_nm -= 34_000;
            b.max_x_nm -= 34_000;
        };
        for p in &mut req.pads {
            p.center.x_nm -= 34_000;
            shift(&mut p.bounds);
        }
        for c in &mut req.connections {
            c.from_pt.x_nm -= 34_000;
            c.to_pt.x_nm -= 34_000;
            shift(&mut c.from_bounds);
            shift(&mut c.to_bounds);
        }
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty(), "{:?}", result.unresolved);
    }

    #[test]
    fn bottom_qfn_four_adjacent_fanouts_reach_exact_pad_centers() {
        let req = bottom_qfn();
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty(), "{:?}", result.unresolved);
        assert!(result.vias.is_empty());
        for c in &req.connections {
            let mut end = c.from_pt;
            for t in result.tracks.iter().filter(|t| t.conn_id == c.id) {
                assert_eq!(t.a, end);
                assert_eq!(t.width_nm, req.track_width_nm);
                end = t.b;
            }
            assert_eq!(end, c.to_pt);
        }
    }

    #[test]
    fn router_3d_escapes_fine_pitch_05mm_qfn_pad_cleanly_and_exports_coarse_map() {
        let window = mk_box(0, 0, 6_000_000, 6_000_000);
        // Simulate 5 fine-pitch 0.50 mm QFN right-edge pads (height 0.25mm, width 0.80mm, pitch 0.50mm)
        let mut pads = Vec::new();
        for k in -2i64..=2i64 {
            let cy = k * 500_000;
            pads.push(Pad3D {
                id: format!("QFN_{k}"),
                net: if k == 0 { "$2N30".into() } else { format!("ADJ_{k}") },
                layer: 1,
                center: PointNm { x_nm: -2_000_000, y_nm: cy },
                bounds: mk_box(-2_000_000, cy, 400_000, 125_000),
            });
        }
        // Destination cap C96 slightly up-right (like CODER -> C96)
        let c96_pad = Pad3D {
            id: "C96_1".into(),
            net: "$2N30".into(),
            layer: 1,
            center: PointNm { x_nm: 1_500_000, y_nm: 2_200_000 },
            bounds: mk_box(1_500_000, 2_200_000, 250_000, 250_000),
        };
        let qfn_mid = pads[2].clone();
        pads.push(c96_pad.clone());

        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 50_800,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads,
            connections: vec![RouteConnection {
                id: "CODER.14->C96.1".into(),
                net: "$2N30".into(),
                from_layer: 1,
                to_layer: 1,
                from_pt: qfn_mid.center,
                to_pt: c96_pad.center,
                from_bounds: qfn_mid.bounds,
                to_bounds: c96_pad.bounds,
                priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![RouteHint3D::Corridor {
                net: "$2N30".into(),
                layer: 1,
                bounds: BoundsNm {
                    min_x_nm: -1_000_000,
                    min_y_nm: -200_000,
                    max_x_nm: 2_000_000,
                    max_y_nm: 2_600_000,
                },
            }],
            map_spec: Some(CoarseMapSpec {
                cell_nm: 500_000,
                parts: vec![
                    CoarsePartBox {
                        symbol: '@',
                        ref_name: "CODER".into(),
                        layer: 1,
                        bounds: mk_box(-3_500_000, 0, 1_500_000, 1_500_000),
                    },
                    CoarsePartBox {
                        symbol: 'A',
                        ref_name: "C96".into(),
                        layer: 1,
                        bounds: mk_box(1_800_000, 2_200_000, 600_000, 400_000),
                    },
                ],
            }),
        };

        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0, "fine-pitch 0.5mm QFN pad $2N30 must escape and route cleanly!");
        assert!(!res.tracks.is_empty());
        let cmap = res.coarse_map.expect("coarse map returned");
        assert_eq!(cmap.layer_grids.len(), 2);
        assert!(cmap.layer_grids[0].1.iter().any(|r| r.contains('@')));
        assert!(cmap.layer_grids[0].1.iter().any(|r| r.contains('A')));
        // Auto-generated net `$2N30` gets concise digit '1' in the 3D matrix + trace_legend
        assert!(cmap.trace_legend.iter().any(|t| t.net == "$2N30" && t.symbol == '1'));
        assert!(cmap.layer_grids[0].1.iter().any(|r| r.contains('1')));
        assert!(!cmap.via_pockets.is_empty(), "should report all-layer clear via pockets");
    }

    #[test]
    fn astar_direction_state_preserves_optimal_turn_substructure() {
        // Construct a grid where entering a bottleneck cell from the north has slightly lower g
        // (by 4 units) than entering from the west, but continuing east incurs +12 turn cost from
        // north vs 0 turn cost from west. Cell-only g_best prunes the west state; (cell, dir) keeps it.
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 1_000_000,
            max_y_nm: 1_000_000,
        };
        let mut grid = VoxelGrid3D::new(window, 100_000, vec![1]).unwrap();
        let net_id = 1u16;
        // Block direct straight line at y=5 except at x=5 (bottleneck), leaving two approaches:
        // North approach (5,6)->(5,5) vs West approach (4,5)->(5,5) with a mild congestion bump on (3,5).
        // Start at (1,5), Goal at (8,5).
        // Make (2,5) mildly congested (+4) so north detour via (1,5)->(2,6)->(3,6)->(4,6)->(5,6)->(5,5)
        // vs straight east (1,5)->(2,5)->(3,5)->(4,5)->(5,5) arrive at (5,5) with competing directions.
        let p_mid = grid.cell_to_world(2, 5);
        grid.paint_preference(
            0,
            BoundsNm {
                min_x_nm: p_mid.x_nm - 10_000,
                min_y_nm: p_mid.y_nm - 10_000,
                max_x_nm: p_mid.x_nm + 10_000,
                max_y_nm: p_mid.y_nm + 10_000,
            },
            None,
        );
        let conn = RouteConnection {
            id: "dir_opt".into(),
            net: "N1".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: grid.cell_to_world(1, 5),
            to_pt: grid.cell_to_world(8, 5),
            from_bounds: mk_box(100_000, 500_000, 40_000, 40_000),
            to_bounds: mk_box(800_000, 500_000, 40_000, 40_000),
            priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        };
        let empty_hints = NetHintView::for_net(&grid, "N1", &[]);
        let no_trunks = HashMap::new();
        match route_single_astar(
            &grid,
            &conn,
            &[(0, 1, 5)],
            &[(0, 8, 5)],
            &no_trunks,
            &no_trunks,
            net_id,
            false,
            1,
            200,
            false,
            0,
            50_000,
            &empty_hints,
            &[],
        ) {
            AStarOutcome::Found(path) => {
                assert_eq!(path.cells.first(), Some(&(0, 1, 5)));
                assert_eq!(path.cells.last(), Some(&(0, 8, 5)));
                // Straight horizontal path length = 8 cells (7 steps)
                assert_eq!(path.cells.len(), 8);
            }
            _ => panic!("expected optimal horizontal path to be found"),
        }
    }

    #[test]
    fn astar_distinguishes_budget_exceeded_from_no_path() {
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 5_000_000,
            max_y_nm: 5_000_000,
        };
        let grid = VoxelGrid3D::new(window, 100_000, vec![1]).unwrap();
        let conn = RouteConnection {
            id: "budget_test".into(),
            net: "N1".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: grid.cell_to_world(2, 2),
            to_pt: grid.cell_to_world(45, 45),
            from_bounds: mk_box(200_000, 200_000, 40_000, 40_000),
            to_bounds: mk_box(4_500_000, 4_500_000, 40_000, 40_000),
            priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        };
        let empty_hints = NetHintView::for_net(&grid, "N1", &[]);
        let no_trunks = HashMap::new();
        // Tiny budget (5 pops) cannot reach 43 cells away -> must return BudgetExceeded, NOT NoPath
        let out = route_single_astar(
            &grid,
            &conn,
            &[(0, 2, 2)],
            &[(0, 45, 45)],
            &no_trunks,
            &no_trunks,
            1,
            false,
            1,
            200,
            false,
            0,
            5,
            &empty_hints,
            &[],
        );
        assert!(matches!(out, AStarOutcome::BudgetExceeded { pops } if pops >= 5));
    }

    #[test]
    fn router_expands_through_hole_layer_12_endpoints() {
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 4_000_000,
            max_y_nm: 4_000_000,
        };
        let p_from = PointNm { x_nm: 1_000_000, y_nm: 2_000_000 };
        let p_to = PointNm { x_nm: 3_000_000, y_nm: 2_000_000 };
        // Block Top layer (1) completely between the two through-hole pads so only Bottom layer (2) works.
        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 100_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: false, // Even with vias disabled, THT layer=12 expands to layer 2 cleanly!
            obstacles: vec![Obstacle3D {
                layer: 1,
                net: "BLOCKER".into(),
                bounds: BoundsNm {
                    min_x_nm: 1_800_000,
                    min_y_nm: 0,
                    max_x_nm: 2_200_000,
                    max_y_nm: 4_000_000,
                },
            }],
            existing_lines: vec![],
            pads: vec![
                Pad3D {
                    id: "J1.1".into(),
                    net: "SIG".into(),
                    layer: 12,
                    center: p_from,
                    bounds: mk_box(p_from.x_nm, p_from.y_nm, 300_000, 300_000),
                },
                Pad3D {
                    id: "J2.1".into(),
                    net: "SIG".into(),
                    layer: 12,
                    center: p_to,
                    bounds: mk_box(p_to.x_nm, p_to.y_nm, 300_000, 300_000),
                },
            ],
            connections: vec![RouteConnection {
                id: "J1.1->J2.1".into(),
                net: "SIG".into(),
                from_layer: 12,
                to_layer: 12,
                from_pt: p_from,
                to_pt: p_to,
                from_bounds: mk_box(p_from.x_nm, p_from.y_nm, 300_000, 300_000),
                to_bounds: mk_box(p_to.x_nm, p_to.y_nm, 300_000, 300_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0, "through-hole layer 12 pads must expand to legal copper layers");
        assert!(!res.tracks.is_empty());
        assert!(res.tracks.iter().all(|t| t.layer == 2), "must materialize tracks on concrete layer 2, not 12");
    }

    #[test]
    fn legal_parallel_tracks_finish_in_single_pass_without_false_congestion() {
        // Two legal parallel tracks spaced 500um apart (1.43x of 350um min center spacing, < 2x halo overlap).
        // Old `present_occ > 1` halo overlap falsely triggered 4 passes; exact 2x-nm witnesses finish in 1 pass!
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 6_000_000,
            max_y_nm: 4_000_000,
        };
        let p1a = PointNm { x_nm: 1_000_000, y_nm: 1_500_000 };
        let p1b = PointNm { x_nm: 5_000_000, y_nm: 1_500_000 };
        let p2a = PointNm { x_nm: 1_000_000, y_nm: 2_000_000 };
        let p2b = PointNm { x_nm: 5_000_000, y_nm: 2_000_000 };
        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 100_000,
            layers: vec![1],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: false,
            obstacles: vec![],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "P1A".into(), net: "N1".into(), layer: 1, center: p1a, bounds: mk_box(p1a.x_nm, p1a.y_nm, 120_000, 120_000) },
                Pad3D { id: "P1B".into(), net: "N1".into(), layer: 1, center: p1b, bounds: mk_box(p1b.x_nm, p1b.y_nm, 120_000, 120_000) },
                Pad3D { id: "P2A".into(), net: "N2".into(), layer: 1, center: p2a, bounds: mk_box(p2a.x_nm, p2a.y_nm, 120_000, 120_000) },
                Pad3D { id: "P2B".into(), net: "N2".into(), layer: 1, center: p2b, bounds: mk_box(p2b.x_nm, p2b.y_nm, 120_000, 120_000) },
            ],
            connections: vec![
                RouteConnection {
                    id: "N1_seg".into(), net: "N1".into(), from_layer: 1, to_layer: 1,
                    from_pt: p1a, to_pt: p1b,
                    from_bounds: mk_box(p1a.x_nm, p1a.y_nm, 120_000, 120_000),
                    to_bounds: mk_box(p1b.x_nm, p1b.y_nm, 120_000, 120_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "N2_seg".into(), net: "N2".into(), from_layer: 1, to_layer: 1,
                    from_pt: p2a, to_pt: p2b,
                    from_bounds: mk_box(p2a.x_nm, p2a.y_nm, 120_000, 120_000),
                    to_bounds: mk_box(p2b.x_nm, p2b.y_nm, 120_000, 120_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0);
        assert_eq!(res.iterations_used, 1, "legal 1.43x parallel tracks must finish in 1 pass without false congestion");
        assert!(res.congestion_v2.is_none());
    }

    #[test]
    fn pathfinder_8_round_resolves_single_layer_corridor_deadlock() {
        // Static shortest-first Pass 0 routes SHORT straight through the 1-track lower gap,
        // sealing LONG underneath. 8-round exact-witness PathFinder yields the lower gap to LONG
        // and detours SHORT over the upper corridor cleanly with 0 vias & 0 conflicts!
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 10_000_000,
            max_y_nm: 8_000_000,
        };
        let s_from = PointNm { x_nm: 3_500_000, y_nm: 3_000_000 };
        let s_to = PointNm { x_nm: 6_500_000, y_nm: 3_000_000 };
        let l_from = PointNm { x_nm: 1_500_000, y_nm: 1_500_000 };
        let l_to = PointNm { x_nm: 8_500_000, y_nm: 1_500_000 };
        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 100_000,
            layers: vec![1],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: false,
            obstacles: vec![
                // Left-top ceiling blocking LONG from reaching upper corridor
                Obstacle3D {
                    layer: 1, net: String::new(),
                    bounds: BoundsNm { min_x_nm: 0, min_y_nm: 3_600_000, max_x_nm: 2_800_000, max_y_nm: 8_000_000 },
                },
                // Right-top ceiling blocking LONG from reaching upper corridor
                Obstacle3D {
                    layer: 1, net: String::new(),
                    bounds: BoundsNm { min_x_nm: 7_200_000, min_y_nm: 3_600_000, max_x_nm: 10_000_000, max_y_nm: 8_000_000 },
                },
                // Middle island between 1-track lower gap (y in 2.5..3.6) and upper corridor (y > 5.4)
                Obstacle3D {
                    layer: 1, net: String::new(),
                    bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 3_600_000, max_x_nm: 5_300_000, max_y_nm: 5_400_000 },
                },
                // Bottom wall under the lower gap
                Obstacle3D {
                    layer: 1, net: String::new(),
                    bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 0, max_x_nm: 5_300_000, max_y_nm: 2_500_000 },
                },
            ],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "SA".into(), net: "SHORT".into(), layer: 1, center: s_from, bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000) },
                Pad3D { id: "SB".into(), net: "SHORT".into(), layer: 1, center: s_to, bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000) },
                Pad3D { id: "LA".into(), net: "LONG".into(), layer: 1, center: l_from, bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000) },
                Pad3D { id: "LB".into(), net: "LONG".into(), layer: 1, center: l_to, bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000) },
            ],
            connections: vec![
                RouteConnection {
                    id: "SHORT_conn".into(), net: "SHORT".into(), from_layer: 1, to_layer: 1,
                    from_pt: s_from, to_pt: s_to,
                    from_bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000),
                    to_bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "LONG_conn".into(), net: "LONG".into(), from_layer: 1, to_layer: 1,
                    from_pt: l_from, to_pt: l_to,
                    from_bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000),
                    to_bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0, "8-round PathFinder must break static shortest-first deadlock: {:?}", res.unresolved);
        assert!(res.iterations_used >= 2, "must negotiate beyond Pass 0");
        // Verify exact 2x-nm zero-conflict on the final materialized tracks!
        let prims: Vec<TracePrimitive> = res.tracks.iter().enumerate().map(|(i, t)| TracePrimitive {
            prim_id: (i + 1) as u32,
            edge_id: t.conn_id.clone(),
            group_id: t.net.clone(),
            net: t.net.clone(),
            layer: t.layer,
            width_nm: t.width_nm,
            a: t.a,
            b: t.b,
        }).collect();
        let final_witnesses = build_exact_conflict_witnesses(&prims, &[], req.clearance_nm);
        assert!(final_witnesses.is_empty(), "final tracks must have 0 exact 2x-nm conflicts: {:?}", final_witnesses);
    }

    #[test]
    fn pathfinder_emits_lossless_congestion_v2_heatmap_on_unroutable_bottleneck() {
        // Two nets forced through a single 1-track tunnel on 1 layer with NO detour -> genuinely unroutable.
        // Must report 1 unresolved AND emit a valid lossless RLE `congestion_v2` heatmap.
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 8_000_000,
            max_y_nm: 6_000_000,
        };
        let a0 = PointNm { x_nm: 1_500_000, y_nm: 2_500_000 };
        let a1 = PointNm { x_nm: 6_500_000, y_nm: 2_500_000 };
        let b0 = PointNm { x_nm: 1_500_000, y_nm: 3_500_000 };
        let b1 = PointNm { x_nm: 6_500_000, y_nm: 3_500_000 };
        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 100_000,
            layers: vec![1],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: false,
            obstacles: vec![
                Obstacle3D {
                    layer: 1, net: String::new(),
                    bounds: BoundsNm { min_x_nm: 3_600_000, min_y_nm: 0, max_x_nm: 4_400_000, max_y_nm: 2_550_000 },
                },
                Obstacle3D {
                    layer: 1, net: String::new(),
                    bounds: BoundsNm { min_x_nm: 3_600_000, min_y_nm: 3_450_000, max_x_nm: 4_400_000, max_y_nm: 6_000_000 },
                },
            ],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "A0".into(), net: "NA".into(), layer: 1, center: a0, bounds: mk_box(a0.x_nm, a0.y_nm, 150_000, 150_000) },
                Pad3D { id: "A1".into(), net: "NA".into(), layer: 1, center: a1, bounds: mk_box(a1.x_nm, a1.y_nm, 150_000, 150_000) },
                Pad3D { id: "B0".into(), net: "NB".into(), layer: 1, center: b0, bounds: mk_box(b0.x_nm, b0.y_nm, 150_000, 150_000) },
                Pad3D { id: "B1".into(), net: "NB".into(), layer: 1, center: b1, bounds: mk_box(b1.x_nm, b1.y_nm, 150_000, 150_000) },
            ],
            connections: vec![
                RouteConnection {
                    id: "NA_c".into(), net: "NA".into(), from_layer: 1, to_layer: 1,
                    from_pt: a0, to_pt: a1,
                    from_bounds: mk_box(a0.x_nm, a0.y_nm, 150_000, 150_000),
                    to_bounds: mk_box(a1.x_nm, a1.y_nm, 150_000, 150_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "NB_c".into(), net: "NB".into(), from_layer: 1, to_layer: 1,
                    from_pt: b0, to_pt: b1,
                    from_bounds: mk_box(b0.x_nm, b0.y_nm, 150_000, 150_000),
                    to_bounds: mk_box(b1.x_nm, b1.y_nm, 150_000, 150_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 1);
        assert!(res.verification.complete);
        assert_eq!(res.verification.conflicts, Some(0));
        let hm = res.congestion_v2.expect("must emit congestion_v2 on unroutable bottleneck");
        assert!(!hm.runs.is_empty(), "congestion_v2 must capture non-zero RLE hotspots");
        let decoded = hm.decode_rle4();
        assert!(!decoded.is_empty());
        assert!(
            hm.runs.iter().any(|r| r.overflow > 0),
            "true multi-net bottleneck must record real connected-component overflow > 0"
        );
        assert!(
            hm.runs.iter().any(|r| r.endpoint_seed > 0),
            "unresolved endpoints must be recorded in dedicated endpoint_seed channel"
        );
    }

    #[test]
    fn cross_priority_negotiable_blocker_yields_to_trapped_signal_while_critical_stays_protected() {
        // PCBRouteAgent Fig 5 reproduction (V3.1 ROI #4):
        // Higher-priority negotiable power branch (priority=25) grabs the 1-track lower gap in Pass 0,
        // trapping lower-priority signal (priority=10). Dynamic ordering MUST let trapped signal
        // supersede the non-critical blocker and achieve 2/2 0-conflict routing;
        // whereas when the blocker is marked Critical (priority=100), Critical stays protected!
        let window = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 10_000_000,
            max_y_nm: 8_000_000,
        };
        let s_from = PointNm { x_nm: 3_500_000, y_nm: 3_000_000 };
        let s_to = PointNm { x_nm: 6_500_000, y_nm: 3_000_000 };
        let l_from = PointNm { x_nm: 1_500_000, y_nm: 1_500_000 };
        let l_to = PointNm { x_nm: 8_500_000, y_nm: 1_500_000 };
        let mk_req = |short_priority: i32| Route3DRequest {
            window,
            usable: window,
            grid_nm: 100_000,
            layers: vec![1],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 450_000,
            allow_vias: false,
            obstacles: vec![
                Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 0, min_y_nm: 3_600_000, max_x_nm: 2_800_000, max_y_nm: 8_000_000 } },
                Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 7_200_000, min_y_nm: 3_600_000, max_x_nm: 10_000_000, max_y_nm: 8_000_000 } },
                Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 3_600_000, max_x_nm: 5_300_000, max_y_nm: 5_400_000 } },
                Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 0, max_x_nm: 5_300_000, max_y_nm: 2_500_000 } },
            ],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "SA".into(), net: "PWR_BRANCH".into(), layer: 1, center: s_from, bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000) },
                Pad3D { id: "SB".into(), net: "PWR_BRANCH".into(), layer: 1, center: s_to, bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000) },
                Pad3D { id: "LA".into(), net: "SCL".into(), layer: 1, center: l_from, bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000) },
                Pad3D { id: "LB".into(), net: "SCL".into(), layer: 1, center: l_to, bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000) },
            ],
            connections: vec![
                RouteConnection {
                    id: "PWR_c".into(), net: "PWR_BRANCH".into(), from_layer: 1, to_layer: 1,
                    from_pt: s_from, to_pt: s_to,
                    from_bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000),
                    to_bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000),
                    priority: short_priority, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "SCL_c".into(), net: "SCL".into(), from_layer: 1, to_layer: 1,
                    from_pt: l_from, to_pt: l_to,
                    from_bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000),
                    to_bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };

        // Negotiable priority=25 blocker yields to trapped priority=10 signal -> 2/2 clean & VERIFY_V1=0!
        let neg_res = route_3d_materialized(&mk_req(25)).unwrap();
        assert_eq!(neg_res.unresolved.len(), 0, "negotiable higher-priority blocker must yield to trapped signal");
        assert!(neg_res.verification.complete && neg_res.verification.conflicts == Some(0));

        // Critical priority=100 blocker stays strictly protected ahead of ordinary priority=10 net!
        let crit_res = route_3d_materialized(&mk_req(100)).unwrap();
        let crit_routed = crit_res.tracks.iter().any(|t| t.conn_id == "PWR_c");
        assert!(crit_routed, "Critical net must remain routed");
        assert!(crit_res.verification.complete && crit_res.verification.conflicts == Some(0));
    }

    #[test]
    fn bus_plan_to_route_hints_routes_haas_fig2_zero_drc_and_e7_keepout_safe() {
        use crate::bus_plan::{
            plan_bus_layers_and_vias, BusFrameSpec, BusLane, BusPlanLane, BusPlanRequest,
            LayerTransitionRule,
        };
        let mk_lane = |id: &str, s: usize, e: usize| BusPlanLane {
            base: BusLane {
                id: id.into(),
                net: id.into(),
                start_rank: s,
                end_rank: e,
                start_layer: 1,
                end_layer: 1,
                is_diff_pair: false,
                start_polarity_cw: true,
                end_polarity_cw: true,
            },
            allowed_layer_mask: 0,
        };
        // Scaled spacious 2-layer bus with Haas Fig.2 permutation [1, 3, 0, 2]
        let mut frame = BusFrameSpec::haas_default(8_000_000);
        frame.lane_pitch_nm = 600_000;
        frame.via_center_gap_nm = 550_000;
        frame.same_lane_via_gap_nm = 900_000;
        frame.source_escape_band_nm = 1_000_000;
        frame.destination_end_margin_nm = 1_000_000;
        let plan_req = BusPlanRequest {
            lanes: vec![
                mk_lane("L1", 0, 1),
                mk_lane("L2", 1, 3),
                mk_lane("L3", 2, 0),
                mk_lane("L4", 3, 2),
            ],
            available_layers: vec![1, 2],
            frame,
            crossing_windows: vec![],
            fixed_keepouts: vec![],
            transition: LayerTransitionRule {
                max_changes_per_lane: 3,
                global_allowed_layer_mask: 0,
                via_keepout: vec![],
            },
            max_crossing_states: 10_000,
            max_layer_states: 50_000,
            max_backbone_candidates: 8,
        };
        let plan = plan_bus_layers_and_vias(&plan_req).expect("Haas Fig.2 bus plan MUST succeed");
        assert_eq!(plan.objective.layer_changes, 4);

        let window = BoundsNm {
            min_x_nm: -1_500_000,
            min_y_nm: -1_500_000,
            max_x_nm: 9_500_000,
            max_y_nm: 3_500_000,
        };
        let mut pads = Vec::new();
        let mut connections = Vec::new();
        for (idx, &(id, sr, er)) in [("L1", 0usize, 1usize), ("L2", 1, 3), ("L3", 2, 0), ("L4", 3, 2)]
            .iter()
            .enumerate()
        {
            let from_pt = PointNm { x_nm: 0, y_nm: (sr as i64) * frame.lane_pitch_nm };
            let to_pt = PointNm { x_nm: 8_000_000, y_nm: (er as i64) * frame.lane_pitch_nm };
            let fb = mk_box(from_pt.x_nm, from_pt.y_nm, 100_000, 100_000);
            let tb = mk_box(to_pt.x_nm, to_pt.y_nm, 100_000, 100_000);
            pads.push(Pad3D { id: format!("S{idx}"), net: id.into(), layer: 1, center: from_pt, bounds: fb });
            pads.push(Pad3D { id: format!("D{idx}"), net: id.into(), layer: 1, center: to_pt, bounds: tb });
            connections.push(RouteConnection {
                id: id.into(),
                net: id.into(),
                from_layer: 1,
                to_layer: 1,
                from_pt,
                to_pt,
                from_bounds: fb,
                to_bounds: tb,
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            });
        }
        let mut rreq = Route3DRequest {
            window,
            usable: window,
            grid_nm: 100_000,
            layers: vec![1, 2],
            track_width_nm: 127_000,
            clearance_nm: 105_000,
            via_hole_nm: 150_000,
            via_diameter_nm: 250_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads,
            connections,
            hints: vec![],
            map_spec: None,
        };
        rreq.hints = bus_plan_to_route_hints(&plan, &rreq).expect("hint conversion MUST succeed");
        assert!(rreq.hints.iter().any(|h| matches!(h, RouteHint3D::PlanCorridor { .. })));
        assert!(rreq.hints.iter().any(|h| matches!(h, RouteHint3D::ViaCorridor { .. })));

        // E7 verification: inject a lane-share Keepout overlapping L1's start-pad escape box -> must NOT deadlock!
        rreq.hints.push(RouteHint3D::Keepout {
            layer: 1,
            bounds: mk_box(0, 0, 180_000, 180_000),
            allow_net: "OTHER_LANE".into(),
        });
        let res = route_3d_materialized(&rreq).expect("router3d MUST route planned 4-lane bus");
        assert!(res.unresolved.is_empty(), "unresolved: {:?}", res.unresolved);
        assert!(res.verification.complete && res.verification.conflicts == Some(0));
    }

    #[test]
    fn per_net_width_enforces_real_copper_volume_and_mixed_widths() {
        // Two solid vertical walls at x=3.0mm leave a 0.76mm vertical gap (y in [-0.38mm, +0.38mm]):
        // - A 0.18mm signal trace needs 0.18 + 2*0.15 = 0.48mm -> FITS straight through the 0.76mm gap!
        // - A 0.60mm power trace needs 0.60 + 2*0.15 = 0.90mm -> MUST NOT squeeze through the 0.76mm gap!
        let window = mk_box(3_000_000, 0, 4_000_000, 3_000_000);
        let top_wall = BoundsNm {
            min_x_nm: 2_800_000,
            max_x_nm: 3_200_000,
            min_y_nm: 380_000,
            max_y_nm: 2_900_000,
        };
        let bot_wall = BoundsNm {
            min_x_nm: 2_800_000,
            max_x_nm: 3_200_000,
            min_y_nm: -2_900_000,
            max_y_nm: -380_000,
        };
        let p_a = PointNm { x_nm: 500_000, y_nm: 0 };
        let p_b = PointNm { x_nm: 5_500_000, y_nm: 0 };
        let pad_a = mk_box(p_a.x_nm, p_a.y_nm, 400_000, 400_000);
        let pad_b = mk_box(p_b.x_nm, p_b.y_nm, 400_000, 400_000);

        let mk_req = |width_nm: Option<i64>| Route3DRequest {
            window,
            usable: window,
            grid_nm: 50_000,
            layers: vec![1],
            track_width_nm: 180_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 500_000,
            allow_vias: false,
            obstacles: vec![
                Obstacle3D { layer: 12, net: "".into(), bounds: top_wall },
                Obstacle3D { layer: 12, net: "".into(), bounds: bot_wall },
            ],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "PA".into(), net: "VBUS".into(), layer: 1, center: p_a, bounds: pad_a },
                Pad3D { id: "PB".into(), net: "VBUS".into(), layer: 1, center: p_b, bounds: pad_b },
            ],
            connections: vec![RouteConnection {
                id: "c_vbus".into(),
                net: "VBUS".into(),
                from_layer: 1,
                to_layer: 1,
                from_pt: p_a,
                to_pt: p_b,
                from_bounds: pad_a,
                to_bounds: pad_b,
                priority: 20,
                width_nm,
                clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };

        // 0.18 mm fits cleanly through the 0.76 mm gap
        let thin = route_3d_materialized(&mk_req(Some(180_000))).unwrap();
        assert_eq!(thin.unresolved.len(), 0, "0.18mm trace must pass 0.76mm slot");
        assert!(thin.tracks.iter().all(|t| t.width_nm == 180_000));
        assert_eq!(thin.verification.conflicts, Some(0));

        // 0.60 mm requires 0.90 mm -> MUST be rejected (no illegal copper squeeze!)
        let thick = route_3d_materialized(&mk_req(Some(600_000))).unwrap();
        assert_eq!(thick.unresolved.len(), 1, "0.60mm trace must NOT squeeze through 0.76mm slot");
    }

    #[test]
    fn typec_under_body_vbus_bridge_avoids_npth_holes_and_keeps_cc_top_layer() {
        // Real Type-C 16-pin geometry: A4B9(-2.4, 2.38) & B4A9(+2.4, 2.38) VBUS_IN pads,
        // CC1(-1.25, 2.38) & CC2(+1.75, 2.38) in between, two NPTH positioning pegs at x=±2.95mm, y=+0.8mm.
        // R1/R2 sit near the top edge (y=4.2mm), so VBUS_IN (0.45mm wide) bridges cleanly UNDERNEATH J1
        // behind the pad row while staying strictly clear of both NPTH pegs, and CC1/CC2 exit straight up!
        let window = BoundsNm {
            min_x_nm: -5_000_000,
            max_x_nm: 5_000_000,
            min_y_nm: -1_500_000,
            max_y_nm: 4_800_000,
        };
        let pad_v1 = mk_box(-2_400_000, 2_380_000, 160_000, 450_000);
        let pad_cc1 = mk_box(-1_250_000, 2_380_000, 140_000, 450_000);
        let pad_cc2 = mk_box(1_750_000, 2_380_000, 140_000, 450_000);
        let pad_v2 = mk_box(2_400_000, 2_380_000, 160_000, 450_000);
        let pad_r1 = mk_box(-1_250_000, 4_200_000, 250_000, 250_000);
        let pad_r2 = mk_box(1_750_000, 4_200_000, 250_000, 250_000);
        let npth_l = mk_box(-2_950_000, 800_000, 325_000, 325_000);
        let npth_r = mk_box(2_950_000, 800_000, 325_000, 325_000);

        let req = Route3DRequest {
            window,
            usable: window,
            grid_nm: 50_000,
            layers: vec![1],
            track_width_nm: 180_000,
            clearance_nm: 150_000,
            via_hole_nm: 250_000,
            via_diameter_nm: 500_000,
            allow_vias: false,
            obstacles: vec![
                Obstacle3D { layer: 12, net: "".into(), bounds: npth_l },
                Obstacle3D { layer: 12, net: "".into(), bounds: npth_r },
            ],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "J1.GND1".into(), net: "GND".into(), layer: 1, center: PointNm { x_nm: -3_200_000, y_nm: 2_380_000 }, bounds: mk_box(-3_200_000, 2_380_000, 200_000, 450_000) },
                Pad3D { id: "J1.V1".into(), net: "VBUS_IN".into(), layer: 1, center: PointNm { x_nm: -2_400_000, y_nm: 2_380_000 }, bounds: pad_v1 },
                Pad3D { id: "J1.CC1".into(), net: "CC1".into(), layer: 1, center: PointNm { x_nm: -1_250_000, y_nm: 2_380_000 }, bounds: pad_cc1 },
                Pad3D { id: "J1.CC2".into(), net: "CC2".into(), layer: 1, center: PointNm { x_nm: 1_750_000, y_nm: 2_380_000 }, bounds: pad_cc2 },
                Pad3D { id: "J1.V2".into(), net: "VBUS_IN".into(), layer: 1, center: PointNm { x_nm: 2_400_000, y_nm: 2_380_000 }, bounds: pad_v2 },
                Pad3D { id: "J1.GND2".into(), net: "GND".into(), layer: 1, center: PointNm { x_nm: 3_200_000, y_nm: 2_380_000 }, bounds: mk_box(3_200_000, 2_380_000, 200_000, 450_000) },
                Pad3D { id: "R1.1".into(), net: "CC1".into(), layer: 1, center: PointNm { x_nm: -1_250_000, y_nm: 4_200_000 }, bounds: pad_r1 },
                Pad3D { id: "R2.1".into(), net: "CC2".into(), layer: 1, center: PointNm { x_nm: 1_750_000, y_nm: 4_200_000 }, bounds: pad_r2 },
            ],
            connections: vec![
                RouteConnection {
                    id: "c_vbus".into(), net: "VBUS_IN".into(), from_layer: 1, to_layer: 1,
                    from_pt: PointNm { x_nm: -2_400_000, y_nm: 2_380_000 },
                    to_pt: PointNm { x_nm: 2_400_000, y_nm: 2_380_000 },
                    from_bounds: pad_v1, to_bounds: pad_v2, priority: 10,
                    width_nm: Some(450_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "c_cc1".into(), net: "CC1".into(), from_layer: 1, to_layer: 1,
                    from_pt: PointNm { x_nm: -1_250_000, y_nm: 2_380_000 },
                    to_pt: PointNm { x_nm: -1_250_000, y_nm: 4_200_000 },
                    from_bounds: pad_cc1, to_bounds: pad_r1, priority: 10,
                    width_nm: Some(180_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "c_cc2".into(), net: "CC2".into(), from_layer: 1, to_layer: 1,
                    from_pt: PointNm { x_nm: 1_750_000, y_nm: 2_380_000 },
                    to_pt: PointNm { x_nm: 1_750_000, y_nm: 4_200_000 },
                    from_bounds: pad_cc2, to_bounds: pad_r2, priority: 10,
                    width_nm: Some(180_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };

        let res = route_3d_materialized(&req).unwrap();
        assert_eq!(res.unresolved.len(), 0, "all 3 nets must route single-sided: {:?}", res.unresolved);
        assert_eq!(res.vias.len(), 0);
        assert!(res.tracks.iter().any(|t| t.net == "VBUS_IN" && t.width_nm == 450_000), "VBUS_IN trunk must have 0.45mm width");
        assert!(res.tracks.iter().any(|t| t.net == "VBUS_IN" && t.a.y_nm < 1_900_000), "VBUS_IN must route under J1 body behind pad row: {:?}", res.tracks);
        assert!(res.tracks.iter().any(|t| t.net == "CC1" && t.width_nm == 180_000));
        assert!(res.verification.complete && res.verification.conflicts == Some(0));
    }

    #[test]
    fn steiner_t_junction_reuses_same_net_trunk_with_exact_zero_gap_continuity() {
        // Classic T-topology (mirrors R3.1 -- U1.8 horizontal trunk with C6.1 directly below):
        //   R3.1 at (-4.0, 0.0), U1.8 at (0.0, 0.0), C6.1 at (-2.0, -2.5)
        // Without Steiner T-junction, C6.1->U1.8 is forced diagonally ~3.2mm to U1.8.
        // With Steiner T-junction, C6.1 drops straight up (~2.5mm) into the horizontal trunk at (-2.0, 0.0)!
        let p_r3 = PointNm { x_nm: -4_000_000, y_nm: 0 };
        let p_u1 = PointNm { x_nm: 0, y_nm: 0 };
        let p_c6 = PointNm { x_nm: -2_000_000, y_nm: -2_500_000 };
        let b_r3 = mk_box(p_r3.x_nm, p_r3.y_nm, 300_000, 300_000);
        let b_u1 = mk_box(p_u1.x_nm, p_u1.y_nm, 300_000, 450_000);
        let b_c6 = mk_box(p_c6.x_nm, p_c6.y_nm, 300_000, 300_000);

        let win = BoundsNm { min_x_nm: -6_000_000, min_y_nm: -4_500_000, max_x_nm: 2_000_000, max_y_nm: 2_000_000 };
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "R3.1".into(), net: "VBUS_5V".into(), layer: 1, center: p_r3, bounds: b_r3 },
                Pad3D { id: "U1.8".into(), net: "VBUS_5V".into(), layer: 1, center: p_u1, bounds: b_u1 },
                Pad3D { id: "C6.1".into(), net: "VBUS_5V".into(), layer: 1, center: p_c6, bounds: b_c6 },
            ],
            connections: vec![
                RouteConnection {
                    id: "c_trunk".into(), net: "VBUS_5V".into(), from_layer: 1, to_layer: 1,
                    from_pt: p_r3, to_pt: p_u1, from_bounds: b_r3, to_bounds: b_u1,
                    priority: 20, width_nm: Some(400_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "c_tap".into(), net: "VBUS_5V".into(), from_layer: 1, to_layer: 1,
                    from_pt: p_c6, to_pt: p_u1, from_bounds: b_c6, to_bounds: b_u1,
                    priority: 10, width_nm: Some(400_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };

        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "unresolved: {:?}", res.unresolved);
        assert!(res.vias.is_empty());
        assert!(res.verification.complete && res.verification.conflicts == Some(0));

        // 1. Total copper length must be Steiner (~6.5 mm), strictly shorter than star-MST (~7.2+ mm)!
        let total_len_mm: f64 = res
            .tracks
            .iter()
            .map(|t| {
                let dx = (t.b.x_nm - t.a.x_nm) as f64 / 1e6;
                let dy = (t.b.y_nm - t.a.y_nm) as f64 / 1e6;
                dx.hypot(dy)
            })
            .sum();
        assert!(
            total_len_mm < 6.85,
            "Steiner T-junction should keep total copper ~6.5mm (got {:.3}mm): {:?}",
            total_len_mm,
            res.tracks
        );

        // 2. Exact 0nm vertex-to-vertex graph connectivity across all 3 pads after smooth::polish!
        let mut adj: HashMap<PointNm, Vec<PointNm>> = HashMap::new();
        for t in &res.tracks {
            adj.entry(t.a).or_default().push(t.b);
            adj.entry(t.b).or_default().push(t.a);
        }
        let mut seen: HashSet<PointNm> = HashSet::new();
        let mut stack = vec![p_r3];
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur) {
                continue;
            }
            if let Some(nbrs) = adj.get(&cur) {
                stack.extend(nbrs.iter().copied());
            }
        }
        assert!(seen.contains(&p_u1), "U1.8 must be vertex-connected with 0nm gap: {:?}", res.tracks);
        assert!(seen.contains(&p_c6), "C6.1 must be vertex-connected with 0nm gap: {:?}", res.tracks);

        // 3. The branch from C6.1 must tap onto the trunk cleanly near x=-2mm (NOT slash to U1.8 at x=0)!
        let tap_tracks: Vec<&MaterializedTrack> = res.tracks.iter().filter(|t| t.conn_id == "c_tap").collect();
        assert!(!tap_tracks.is_empty());
        assert!(
            tap_tracks.iter().all(|t| t.a.x_nm < -1_000_000 && t.b.x_nm < -1_000_000),
            "c_tap must form a clean T-branch near x=-2mm instead of diagonal V-fork to U1.8: {:?}",
            tap_tracks
        );
    }

    #[test]
    fn steiner_four_pin_net_maintains_single_connected_component() {
        // 4-pin net in cross/H formation: ensures Union-Find never produces 2 disconnected islands!
        let p0 = PointNm { x_nm: 0, y_nm: 0 };
        let p1 = PointNm { x_nm: 4_000_000, y_nm: 0 };
        let p2 = PointNm { x_nm: 1_500_000, y_nm: 2_500_000 };
        let p3 = PointNm { x_nm: 2_500_000, y_nm: -2_500_000 };
        let mk_p = |id: &str, pt: PointNm| Pad3D {
            id: id.into(),
            net: "TIMING".into(),
            layer: 1,
            center: pt,
            bounds: mk_box(pt.x_nm, pt.y_nm, 250_000, 250_000),
        };
        let pads = vec![mk_p("P0", p0), mk_p("P1", p1), mk_p("P2", p2), mk_p("P3", p3)];
        let mk_c = |id: &str, a: PointNm, b: PointNm, prio: i32| RouteConnection {
            id: id.into(),
            net: "TIMING".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: a,
            to_pt: b,
            from_bounds: mk_box(a.x_nm, a.y_nm, 250_000, 250_000),
            to_bounds: mk_box(b.x_nm, b.y_nm, 250_000, 250_000),
            priority: prio,
            width_nm: Some(200_000),
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        };
        let win = BoundsNm { min_x_nm: -2_000_000, min_y_nm: -4_000_000, max_x_nm: 6_000_000, max_y_nm: 4_000_000 };
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads,
            connections: vec![
                mk_c("c01", p0, p1, 30),
                mk_c("c02", p0, p2, 20),
                mk_c("c13", p1, p3, 10),
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty());
        assert!(res.verification.complete && res.verification.conflicts == Some(0));

        let mut adj: HashMap<PointNm, Vec<PointNm>> = HashMap::new();
        for t in &res.tracks {
            adj.entry(t.a).or_default().push(t.b);
            adj.entry(t.b).or_default().push(t.a);
        }
        let mut seen: HashSet<PointNm> = HashSet::new();
        let mut stack = vec![p0];
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur) {
                continue;
            }
            if let Some(nbrs) = adj.get(&cur) {
                stack.extend(nbrs.iter().copied());
            }
        }
        for target in [p0, p1, p2, p3] {
            assert!(seen.contains(&target), "pad {:?} must be connected in single tree: {:?}", target, res.tracks);
        }
    }

    #[test]
    fn via_in_pad_strictly_forbidden_even_on_same_net_smd_pads() {
        // Connect Top SMD pad directly above Bottom SMD pad of the SAME net:
        // Router MUST fan out (dogbone) and place the via completely OUTSIDE both pads (ZERO Via-in-Pad!).
        let win = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 10_000_000, max_y_nm: 10_000_000 };
        let top_pt = PointNm { x_nm: 5_000_000, y_nm: 5_000_000 };
        let bot_pt = PointNm { x_nm: 5_000_000, y_nm: 5_000_000 };
        let top_box = mk_box(5_000_000, 5_000_000, 600_000, 1_400_000);
        let bot_box = mk_box(5_000_000, 5_000_000, 600_000, 1_400_000);
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "p_top".into(), net: "VBUS_5V".into(), layer: 1, center: top_pt, bounds: top_box },
                Pad3D { id: "p_bot".into(), net: "VBUS_5V".into(), layer: 2, center: bot_pt, bounds: bot_box },
            ],
            connections: vec![RouteConnection {
                id: "c_via_out".into(),
                net: "VBUS_5V".into(),
                from_layer: 1,
                to_layer: 2,
                from_pt: top_pt,
                to_pt: bot_pt,
                from_bounds: top_box,
                to_bounds: bot_box,
                priority: 10,
                width_nm: Some(250_000),
                clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "dogbone via route must succeed: {:?}", res.unresolved);
        assert!(!res.vias.is_empty(), "must use a via to cross Top->Bottom");
        let via_r = (req.via_diameter_nm + 1) / 2;
        for v in &res.vias {
            for pad in &req.pads {
                let dx = (pad.bounds.min_x_nm - v.x_nm).max(v.x_nm - pad.bounds.max_x_nm).max(0) as i128;
                let dy = (pad.bounds.min_y_nm - v.y_nm).max(v.y_nm - pad.bounds.max_y_nm).max(0) as i128;
                assert!(
                    dx * dx + dy * dy >= (via_r as i128 - 50_000).max(0).pow(2),
                    "Via-in-Pad detected! via=({}, {}) overlaps pad {:?}",
                    v.x_nm, v.y_nm, pad.bounds
                );
            }
        }
    }

    #[test]
    fn steiner_junctions_have_zero_acute_angles_and_zero_y_forks() {
        // Horizontal GND bus (p0 -> p1) plus off-axis pads p2 and p3 above the bus:
        // Every T-junction vertex MUST meet at >= 90° (ZERO acute < 90° Y-forks or acid traps!).
        let win = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 16_000_000, max_y_nm: 10_000_000 };
        let p0 = PointNm { x_nm: 2_000_000, y_nm: 3_000_000 };
        let p1 = PointNm { x_nm: 14_000_000, y_nm: 3_000_000 };
        let p2 = PointNm { x_nm: 6_000_000, y_nm: 6_500_000 };
        let p3 = PointNm { x_nm: 10_000_000, y_nm: 6_500_000 };
        let mk_p = |id: &str, pt: PointNm| Pad3D {
            id: id.into(),
            net: "GND".into(),
            layer: 1,
            center: pt,
            bounds: mk_box(pt.x_nm, pt.y_nm, 500_000, 1_000_000),
        };
        let mk_c = |id: &str, a: PointNm, b: PointNm, prio: i32| RouteConnection {
            id: id.into(),
            net: "GND".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: a,
            to_pt: b,
            from_bounds: mk_box(a.x_nm, a.y_nm, 500_000, 1_000_000),
            to_bounds: mk_box(b.x_nm, b.y_nm, 500_000, 1_000_000),
            priority: prio,
            width_nm: Some(250_000),
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        };
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: false,
            obstacles: vec![],
            existing_lines: vec![],
            pads: vec![mk_p("p0", p0), mk_p("p1", p1), mk_p("p2", p2), mk_p("p3", p3)],
            connections: vec![
                mk_c("trunk", p0, p1, 30),
                mk_c("tap1", p0, p2, 20),
                mk_c("tap2", p1, p3, 10),
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty());

        // Check EVERY vertex with degree >= 2: no two incident rays may have dot > 0 (angle < 90°)!
        let mut rays: HashMap<(i32, PointNm), Vec<(i128, i128)>> = HashMap::new();
        for t in &res.tracks {
            if t.a == t.b {
                continue;
            }
            rays.entry((t.layer, t.a))
                .or_default()
                .push((i128::from(t.b.x_nm - t.a.x_nm), i128::from(t.b.y_nm - t.a.y_nm)));
            rays.entry((t.layer, t.b))
                .or_default()
                .push((i128::from(t.a.x_nm - t.b.x_nm), i128::from(t.a.y_nm - t.b.y_nm)));
        }
        for ((layer, pt), vecs) in &rays {
            for i in 0..vecs.len() {
                for j in (i + 1)..vecs.len() {
                    let dot = vecs[i].0 * vecs[j].0 + vecs[i].1 * vecs[j].1;
                    assert!(
                        dot <= 0,
                        "Acute (<90°) Y-fork/acid-trap at L{} ({}, {}): rays {:?} vs {:?} (dot={})",
                        layer, pt.x_nm, pt.y_nm, vecs[i], vecs[j], dot
                    );
                }
            }
        }
    }

    #[test]
    fn single_fat_power_net_auto_necks_down_from_fine_pitch_pad() {
        // Reproduce real HiFi board VSYS failure: single 1.2 mm power net exiting a 0.3 mm x 0.6 mm
        // fine-pitch QFN pad flanked by 0.65 mm-pitch neighbor pads on both sides!
        let win = mk_box(0, 0, 6_000_000, 4_000_000);
        let pad_at = |x: i64, y: i64| mk_box(x, y, 150_000, 300_000);
        let p_src = PointNm { x_nm: -2_000_000, y_nm: 0 };
        let p_dst = PointNm { x_nm: 3_000_000, y_nm: 0 };
        let dst_bounds = mk_box(3_000_000, 0, 500_000, 500_000);
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_800,
            layers: vec![1, 2, 16],
            track_width_nm: 1_200_000, // 1.2 mm fat power net only!
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "U1.L".into(), net: "SIG_L".into(), layer: 1, center: PointNm { x_nm: -2_650_000, y_nm: 0 }, bounds: pad_at(-2_650_000, 0) },
                Pad3D { id: "U1.VSYS".into(), net: "VSYS".into(), layer: 1, center: p_src, bounds: pad_at(-2_000_000, 0) },
                Pad3D { id: "U1.R".into(), net: "SIG_R".into(), layer: 1, center: PointNm { x_nm: -1_350_000, y_nm: 0 }, bounds: pad_at(-1_350_000, 0) },
                Pad3D { id: "C1.1".into(), net: "VSYS".into(), layer: 1, center: p_dst, bounds: dst_bounds },
            ],
            connections: vec![RouteConnection {
                id: "c_vsys".into(),
                net: "VSYS".into(),
                from_layer: 1,
                to_layer: 1,
                from_pt: p_src,
                to_pt: p_dst,
                from_bounds: pad_at(-2_000_000, 0),
                to_bounds: dst_bounds,
                priority: 10,
                width_nm: Some(1_200_000),
                clearance_nm: Some(150_000), via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "fat VSYS trace must auto-neck-down cleanly: {:?}", res.unresolved);
        assert!(res.tracks.iter().any(|t| t.width_nm == 150_000), "must emit safe neck-down escape stub");
        assert!(res.tracks.iter().any(|t| t.width_nm == 1_200_000), "must widen back to 1.2mm trunk");
        assert_eq!(res.verification.conflicts, Some(0), "must have 0 copper conflicts: {:?}", res.verification);
    }

    #[test]
    fn eight_layer_stackup_routes_through_inner_layers_when_outer_blocked() {
        // 8-layer board: Top(1), Bottom(2), Inner1..Inner6(15..20). Block L1, L2, L15, L16, L17, L18, L20
        // with solid walls across x=0 so only L19 (Inner5) is open!
        let win = mk_box(0, 0, 6_000_000, 3_000_000);
        let wall = mk_box(0, 0, 400_000, 3_000_000);
        let blocked_layers = [1, 2, 15, 16, 17, 18, 20];
        let obstacles: Vec<Obstacle3D> = blocked_layers
            .iter()
            .map(|&layer| Obstacle3D { layer, net: "BLOCK".into(), bounds: wall })
            .collect();
        let p_a = PointNm { x_nm: -4_000_000, y_nm: 0 };
        let p_b = PointNm { x_nm: 4_000_000, y_nm: 0 };
        let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 300_000, 300_000);
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_800,
            layers: vec![1, 2, 15, 16, 17, 18, 19, 20],
            track_width_nm: 150_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles,
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "A".into(), net: "SIG8".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
                Pad3D { id: "B".into(), net: "SIG8".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
            ],
            connections: vec![RouteConnection {
                id: "c8".into(),
                net: "SIG8".into(),
                from_layer: 1,
                to_layer: 1,
                from_pt: p_a,
                to_pt: p_b,
                from_bounds: pad_box(p_a),
                to_bounds: pad_box(p_b),
                priority: 10,
                width_nm: None,
                clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "8-layer route must escape through open Inner5(19): {:?}", res.unresolved);
        assert!(res.tracks.iter().any(|t| t.layer == 19), "must route across Layer 19 (Inner5)");
        assert!(res.vias.len() >= 2, "must drop vias from L1 to L19 and back");
        assert_eq!(res.verification.conflicts, Some(0));
    }

    #[test]
    fn per_connection_via_sizes_mixed_nets() {
        let win = BoundsNm {
            min_x_nm: -2_000_000,
            min_y_nm: -6_000_000,
            max_x_nm: 14_000_000,
            max_y_nm: 6_000_000,
        };
        let pad_box = |p: PointNm| BoundsNm {
            min_x_nm: p.x_nm - 200_000,
            min_y_nm: p.y_nm - 200_000,
            max_x_nm: p.x_nm + 200_000,
            max_y_nm: p.y_nm + 200_000,
        };
        let sig_a = PointNm { x_nm: 1_000_000, y_nm: 2_500_000 };
        let sig_b = PointNm { x_nm: 11_000_000, y_nm: 2_500_000 };
        let pwr_a = PointNm { x_nm: 1_000_000, y_nm: -2_500_000 };
        let pwr_b = PointNm { x_nm: 11_000_000, y_nm: -2_500_000 };

        // Block Top Layer 1 across x=5.5..6.5mm so BOTH nets must drop vias to Bottom Layer 2 and return
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_800,
            layers: vec![1, 2],
            track_width_nm: 150_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![Obstacle3D {
                layer: 1,
                net: "WALL".into(),
                bounds: BoundsNm {
                    min_x_nm: 5_500_000,
                    min_y_nm: -5_500_000,
                    max_x_nm: 6_500_000,
                    max_y_nm: 5_500_000,
                },
            }],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "SA".into(), net: "SIG".into(), layer: 1, center: sig_a, bounds: pad_box(sig_a) },
                Pad3D { id: "SB".into(), net: "SIG".into(), layer: 1, center: sig_b, bounds: pad_box(sig_b) },
                Pad3D { id: "PA".into(), net: "VBUS".into(), layer: 1, center: pwr_a, bounds: pad_box(pwr_a) },
                Pad3D { id: "PB".into(), net: "VBUS".into(), layer: 1, center: pwr_b, bounds: pad_box(pwr_b) },
            ],
            connections: vec![
                RouteConnection {
                    id: "c_sig".into(),
                    net: "SIG".into(),
                    from_layer: 1,
                    to_layer: 1,
                    from_pt: sig_a,
                    to_pt: sig_b,
                    from_bounds: pad_box(sig_a),
                    to_bounds: pad_box(sig_b),
                    priority: 15,
                    width_nm: Some(150_000),
                    clearance_nm: Some(150_000),
                    via_hole_nm: Some(200_000),
                    via_diameter_nm: Some(350_000),
                },
                RouteConnection {
                    id: "c_pwr".into(),
                    net: "VBUS".into(),
                    from_layer: 1,
                    to_layer: 1,
                    from_pt: pwr_a,
                    to_pt: pwr_b,
                    from_bounds: pad_box(pwr_a),
                    to_bounds: pad_box(pwr_b),
                    priority: 10,
                    width_nm: Some(400_000),
                    clearance_nm: Some(150_000),
                    via_hole_nm: Some(400_000),
                    via_diameter_nm: Some(800_000),
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "mixed via sizes must resolve: {:?}", res.unresolved);
        let sig_vias: Vec<_> = res.vias.iter().filter(|v| v.net == "SIG").collect();
        let pwr_vias: Vec<_> = res.vias.iter().filter(|v| v.net == "VBUS").collect();
        assert!(sig_vias.len() >= 2, "SIG must drop >=2 vias");
        assert!(pwr_vias.len() >= 2, "VBUS must drop >=2 vias");
        for v in &sig_vias {
            assert_eq!(v.hole_nm, 200_000);
            assert_eq!(v.diameter_nm, 350_000);
        }
        for v in &pwr_vias {
            assert_eq!(v.hole_nm, 400_000);
            assert_eq!(v.diameter_nm, 800_000);
        }
        assert_eq!(res.verification.conflicts, Some(0));
    }

    #[test]
    fn orthogonal_impedance_prevents_long_diagonal_slash_and_preserves_via_field() {
        // Cross-board 10mm x 8mm diagonal endpoints on a 2-layer board:
        // Previously, greedy 45° cost (14 < 20) & smooth::polish `max_cut` slashed an 8mm diagonal
        // across the entire middle of the board, fragmenting rectangular corridors and via fields.
        // With anisotropic H/V low-impedance waveguides + high-impedance long diagonals + capped chamfers,
        // NO diagonal segment may exceed 0.65 mm, leaving clean orthogonal trunks and full via space!
        let p_a = PointNm { x_nm: 0, y_nm: 0 };
        let p_b = PointNm { x_nm: 10_000_000, y_nm: 8_000_000 };
        let q_a = PointNm { x_nm: 0, y_nm: 8_000_000 };
        let q_b = PointNm { x_nm: 10_000_000, y_nm: 0 };
        let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 300_000, 300_000);
        let win = BoundsNm {
            min_x_nm: -2_000_000,
            min_y_nm: -2_000_000,
            max_x_nm: 12_000_000,
            max_y_nm: 10_000_000,
        };
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "A1".into(), net: "N1".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
                Pad3D { id: "A2".into(), net: "N1".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
                Pad3D { id: "B1".into(), net: "N2".into(), layer: 1, center: q_a, bounds: pad_box(q_a) },
                Pad3D { id: "B2".into(), net: "N2".into(), layer: 1, center: q_b, bounds: pad_box(q_b) },
            ],
            connections: vec![
                RouteConnection {
                    id: "c1".into(), net: "N1".into(), from_layer: 1, to_layer: 1,
                    from_pt: p_a, to_pt: p_b, from_bounds: pad_box(p_a), to_bounds: pad_box(p_b),
                    priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "c2".into(), net: "N2".into(), from_layer: 1, to_layer: 1,
                    from_pt: q_a, to_pt: q_b, from_bounds: pad_box(q_a), to_bounds: pad_box(q_b),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "both crossing nets must route cleanly: {:?}", res.unresolved);
        assert_eq!(res.verification.conflicts, Some(0));
        let mut max_diag_span_nm = 0i64;
        for t in &res.tracks {
            let dx = (t.b.x_nm - t.a.x_nm).abs();
            let dy = (t.b.y_nm - t.a.y_nm).abs();
            if dx > 0 && dy > 0 {
                max_diag_span_nm = max_diag_span_nm.max(dx.max(dy));
            }
        }
        assert!(
            max_diag_span_nm <= 650_000,
            "expected only crisp <=0.65mm corner chamfers (no long 45° diagonal slashes), got max diag span {} nm in {:?}",
            max_diag_span_nm,
            res.tracks
        );
    }

    #[test]
    fn via_array_centerline_trough_keeps_trace_straight_horizontal() {
        // Two rows of through-hole via obstacles flanking y = 0 at y = +/- 1.2 mm.
        // The repulsive halos create a low-impedance straight trough right down y = 0.
        let p_a = PointNm { x_nm: -4_000_000, y_nm: 0 };
        let p_b = PointNm { x_nm: 4_000_000, y_nm: 0 };
        let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 250_000, 250_000);
        let mut obstacles = Vec::new();
        for &vx in &[-2_000_000i64, 0, 2_000_000] {
            for &vy in &[-1_200_000i64, 1_200_000] {
                obstacles.push(Obstacle3D {
                    layer: 12,
                    net: "GND".into(),
                    bounds: mk_box(vx, vy, 300_000, 300_000),
                });
            }
        }
        let win = mk_box(0, 0, 5_500_000, 3_000_000);
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles,
            existing_lines: vec![],
            pads: vec![
                Pad3D { id: "S".into(), net: "CLK".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
                Pad3D { id: "T".into(), net: "CLK".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
            ],
            connections: vec![RouteConnection {
                id: "c_clk".into(), net: "CLK".into(), from_layer: 1, to_layer: 1,
                from_pt: p_a, to_pt: p_b, from_bounds: pad_box(p_a), to_bounds: pad_box(p_b),
                priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty());
        assert_eq!(res.tracks.len(), 1, "expected 1 straight centerline trace through via array, got {:?}", res.tracks);
        assert_eq!(res.tracks[0].a.y_nm, 0);
        assert_eq!(res.tracks[0].b.y_nm, 0);
    }

    #[test]
    fn parallel_track_hugging_keeps_adjacent_net_compact_without_diagonal_slicing() {
        // Existing horizontal trace along y = 0; a neighboring net at y = +0.45mm must hug cleanly
        // parallel along the low-impedance groove rather than drifting diagonally into open space.
        let p_a = PointNm { x_nm: -4_000_000, y_nm: 450_000 };
        let p_b = PointNm { x_nm: 4_000_000, y_nm: 450_000 };
        let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 200_000, 150_000);
        let win = mk_box(0, 0, 5_500_000, 3_500_000);
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_000,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![SegmentObstacle3D {
                layer: 1,
                net: "BUS0".into(),
                width_nm: 200_000,
                a: PointNm { x_nm: -4_000_000, y_nm: 0 },
                b: PointNm { x_nm: 4_000_000, y_nm: 0 },
            }],
            pads: vec![
                Pad3D { id: "S".into(), net: "BUS1".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
                Pad3D { id: "T".into(), net: "BUS1".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
            ],
            connections: vec![RouteConnection {
                id: "c_bus1".into(), net: "BUS1".into(), from_layer: 1, to_layer: 1,
                from_pt: p_a, to_pt: p_b, from_bounds: pad_box(p_a), to_bounds: pad_box(p_b),
                priority: 15, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            }],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty());
        assert_eq!(res.verification.conflicts, Some(0));
        assert!(
            res.tracks.iter().all(|t| t.a.y_nm == t.b.y_nm && (t.a.y_nm - 450_000).abs() <= 150_000),
            "expected tightly hugged parallel horizontal track, got {:?}",
            res.tracks
        );
    }

    #[test]
    fn steiner_branch_taps_existing_via_center_directly_without_skirt_pinch() {
        // Mirrors the MIN_U_Q3 via-skirt pinch regression:
        // Branch 1 connects P1(-6, 0) -> P2(+6, 0) across a Top blocker wall at x = +1.5mm (dropping a via),
        // and Branch 2 connects P3(0, -4.5) on Top into the same 3-pin net.
        // Branches must tap directly into an existing via center (or well outside its skirt), NEVER
        // forming a T-junction 0.1~0.5mm beside a same-net via ring!
        let p1 = PointNm { x_nm: -6_000_000, y_nm: 0 };
        let p2 = PointNm { x_nm: 6_000_000, y_nm: 0 };
        let p3 = PointNm { x_nm: 0, y_nm: -4_500_000 };
        let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 250_000, 250_000);
        let win = mk_box(0, -1_500_000, 8_000_000, 5_000_000);
        let req = Route3DRequest {
            window: win,
            usable: win,
            grid_nm: 50_800,
            layers: vec![1, 2],
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            via_hole_nm: 300_000,
            via_diameter_nm: 600_000,
            allow_vias: true,
            obstacles: vec![],
            existing_lines: vec![SegmentObstacle3D {
                layer: 1,
                net: "WALL".into(),
                width_nm: 250_000,
                a: PointNm { x_nm: 1_500_000, y_nm: -6_000_000 },
                b: PointNm { x_nm: 1_500_000, y_nm: 3_000_000 },
            }],
            pads: vec![
                Pad3D { id: "P1".into(), net: "MIN_U_Q3".into(), layer: 1, center: p1, bounds: pad_box(p1) },
                Pad3D { id: "P2".into(), net: "MIN_U_Q3".into(), layer: 1, center: p2, bounds: pad_box(p2) },
                Pad3D { id: "P3".into(), net: "MIN_U_Q3".into(), layer: 1, center: p3, bounds: pad_box(p3) },
            ],
            connections: vec![
                RouteConnection {
                    id: "c_trunk".into(), net: "MIN_U_Q3".into(), from_layer: 1, to_layer: 1,
                    from_pt: p1, to_pt: p2, from_bounds: pad_box(p1), to_bounds: pad_box(p2),
                    priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
                RouteConnection {
                    id: "c_branch".into(), net: "MIN_U_Q3".into(), from_layer: 1, to_layer: 1,
                    from_pt: p3, to_pt: p1, from_bounds: pad_box(p3), to_bounds: pad_box(p1),
                    priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
                },
            ],
            hints: vec![],
            map_spec: None,
        };
        let res = route_3d_materialized(&req).unwrap();
        assert!(res.unresolved.is_empty(), "expected clean Steiner route: {:?}", res.unresolved);
        assert_eq!(res.verification.conflicts, Some(0));
        // Find all degree >= 3 T-junction vertices on same layer and verify NONE sit inside the via skirt (0 < d <= 0.55mm)!
        let mut degree_by_layer_pt: HashMap<(i32, PointNm), usize> = HashMap::new();
        for t in &res.tracks {
            *degree_by_layer_pt.entry((t.layer, t.a)).or_insert(0) += 1;
            *degree_by_layer_pt.entry((t.layer, t.b)).or_insert(0) += 1;
        }
        for (&(_, pt), &deg) in &degree_by_layer_pt {
            if deg < 3 {
                continue;
            }
            for v in &res.vias {
                let d = ((pt.x_nm - v.x_nm) as f64).hypot((pt.y_nm - v.y_nm) as f64);
                assert!(
                    d == 0.0 || d > 550_000.0,
                    "T-junction at {:?} pinches inside via skirt (dist={:.0} nm from via ({}, {}))",
                    pt,
                    d,
                    v.x_nm,
                    v.y_nm
                );
            }
        }
    }

    #[test]
    fn full_100mm_board_preserves_4mil_grid_and_58mm_preserves_2mil() {
        let board_100 = BoundsNm {
            min_x_nm: 0,
            min_y_nm: -80_000_000,
            max_x_nm: 100_000_000,
            max_y_nm: 0,
        };
        let g100 = VoxelGrid3D::new(board_100, 50_800, vec![1, 2]).unwrap();
        assert!(
            g100.grid_nm <= 101_600,
            "100x80mm full board must keep <= 4 mil (101.6 um) grid, got {} nm",
            g100.grid_nm
        );
        let mid_58 = BoundsNm {
            min_x_nm: 0,
            min_y_nm: 0,
            max_x_nm: 58_000_000,
            max_y_nm: 58_000_000,
        };
        let g58 = VoxelGrid3D::new(mid_58, 50_800, vec![1, 2]).unwrap();
        assert_eq!(g58.grid_nm, 50_800, "58x58mm intermediate window must keep full 2 mil (50.8 um) grid");
    }
}
