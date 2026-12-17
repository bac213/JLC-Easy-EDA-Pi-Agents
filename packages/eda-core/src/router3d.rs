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

use crate::voxel3d::{
    CellStatus, CoarsePartBox, CoarseVoxelMap, VoxelGrid3D, FLAG_PAD, FLAG_SOLID, FLAG_TRACE,
    FLAG_VIA, MAX_NET_ID,
};
use crate::{BoundsNm, PointNm};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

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
        other
            .f_cost
            .cmp(&self.f_cost)
            .then_with(|| other.g_cost.cmp(&self.g_cost))
            .then_with(|| self.state.cmp(&other.state))
    }
}

impl PartialOrd for HeapNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

const DIRS: [(isize, isize, u32); 8] = [
    (1, 0, 10),
    (-1, 0, 10),
    (0, 1, 10),
    (0, -1, 10),
    (1, 1, 14),
    (1, -1, 14),
    (-1, 1, 14),
    (-1, -1, 14),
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

#[inline]
fn octile_heuristic(gx: usize, gy: usize, tx: usize, ty: usize, z: usize, tz: usize, via_cost: u32) -> u32 {
    let dx = gx.abs_diff(tx) as u32;
    let dy = gy.abs_diff(ty) as u32;
    let (lo, hi) = if dx < dy { (dx, dy) } else { (dy, dx) };
    let plane = lo * 14 + (hi - lo) * 10;
    if z == tz {
        plane
    } else {
        plane.saturating_add(via_cost)
    }
}

/// Start A* on the pad itself. A remote free cell does not prove that the
/// intervening stub clears obstacles or already routed copper.
fn find_escape_cell(
    grid: &VoxelGrid3D,
    z: usize,
    pt: PointNm,
    net_id: u16,
    allow_soft: bool,
) -> Option<(usize, usize)> {
    let (x, y) = grid.world_to_cell_clamped(pt.x_nm, pt.y_nm);
    match grid.trace_cell_status(z, x, y, net_id, allow_soft) {
        CellStatus::Blocked => None,
        _ => Some((x, y)),
    }
}

struct AStarPath {
    cells: Vec<(usize, usize, usize)>, // (z, gx, gy)
    had_soft_conflict: bool,
}

struct NetHintView<'a> {
    corridors: Vec<(usize, BoundsNm)>,
    via_targets: Vec<PointNm>,
    keepouts: Vec<(Option<usize>, BoundsNm)>,
    _marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> NetHintView<'a> {
    fn for_net(grid: &VoxelGrid3D, net: &str, hints: &'a [RouteHint3D]) -> Self {
        let mut corridors = Vec::new();
        let mut via_targets = Vec::new();
        let mut keepouts = Vec::new();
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
                            keepouts.push((z_opt, *bounds));
                        }
                    }
                }
                _ => {}
            }
        }
        Self {
            corridors,
            via_targets,
            keepouts,
            _marker: std::marker::PhantomData,
        }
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
    fn in_keepout(&self, z: usize, pt: PointNm) -> bool {
        self.keepouts.iter().any(|&(kz, b)| {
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
}

fn route_single_astar(
    grid: &VoxelGrid3D,
    conn: &RouteConnection,
    start: (usize, usize, usize),
    goal: (usize, usize, usize),
    net_id: u16,
    allow_vias: bool,
    via_clear_cells: usize,
    via_cost: u32,
    allow_soft: bool,
    soft_penalty: u32,
    node_budget: usize,
    net_hints: &NetHintView<'_>,
) -> Option<AStarPath> {
    let in_pad = |z, x, y| {
        let p = grid.cell_to_world(x, y);
        let near = |b: BoundsNm| {
            p.x_nm >= b.min_x_nm - grid.grid_nm && p.x_nm <= b.max_x_nm + grid.grid_nm
                && p.y_nm >= b.min_y_nm - grid.grid_nm && p.y_nm <= b.max_y_nm + grid.grid_nm
        };
        (z == start.0 && near(conn.from_bounds)) || (z == goal.0 && near(conn.to_bounds))
    };
    let total_voxels = grid.layer_count() * grid.width * grid.height;
    let mut g_best = vec![u32::MAX; total_voxels];
    let mut parent = vec![u32::MAX; total_voxels];
    let mut heap = BinaryHeap::new();
    let has_hints = !net_hints.corridors.is_empty()
        || !net_hints.via_targets.is_empty()
        || !net_hints.keepouts.is_empty();

    let start_idx = grid.idx(start.0, start.1, start.2);
    let goal_idx = grid.idx(goal.0, goal.1, goal.2);
    g_best[start_idx] = 0;
    let h_via = if net_hints.via_targets.is_empty() { via_cost } else { via_cost / 4 };
    heap.push(HeapNode {
        f_cost: octile_heuristic(start.1, start.2, goal.1, goal.2, start.0, goal.0, h_via),
        g_cost: 0,
        state: pack_state(start.0, start.1, start.2),
        dir: 8,
    });

    let mut pops = 0usize;
    let mut found = false;

    while let Some(cur) = heap.pop() {
        let (z, gx, gy) = unpack_state(cur.state);
        let cur_idx = grid.idx(z, gx, gy);
        if cur.g_cost > g_best[cur_idx] {
            continue;
        }
        if cur_idx == goal_idx {
            found = true;
            break;
        }
        pops += 1;
        if pops > node_budget {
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

            // Diagonal corner-cutting guard: prevent sneaking diagonally through a 1-cell solid corner.
            if dx != 0 && dy != 0 {
                let s1 = grid.trace_cell_status(z, ux, gy, net_id, allow_soft);
                let s2 = grid.trace_cell_status(z, gx, uy, net_id, allow_soft);
                if matches!(s1, CellStatus::Blocked) || matches!(s2, CellStatus::Blocked) {
                    continue;
                }
            }

            let world_pt = if has_hints {
                Some(grid.cell_to_world(ux, uy))
            } else {
                None
            };
            if let Some(w) = world_pt {
                if n_idx != goal_idx && net_hints.in_keepout(z, w) {
                    continue;
                }
            }

            let extra = if n_idx == goal_idx {
                0
            } else {
                match grid.trace_cell_status(z, ux, uy, net_id, allow_soft) {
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
                // A* keeps one heading per cell. A large 45-degree bend
                // penalty can discard a parallel escape before the halo.
                let (px, py, _) = DIRS[cur.dir as usize];
                if px * dx + py * dy > 0 { 2 } else { 12 }
            };
            let diagonal = dx != 0 && dy != 0;
            let mut preference = grid.preference_cost(z, ux, uy, net_id, diagonal);
            if diagonal && (in_pad(z, gx, gy) || in_pad(z, ux, uy)) {
                preference += 10;
            }
            // Inside an LLM-painted preferred corridor, lower step cost so A* tracks the intended 3D lane!
            let eff_step = if let Some(w) = world_pt {
                if net_hints.in_corridor(z, w) {
                    (step_cost / 2).max(4)
                } else if !net_hints.corridors.is_empty() {
                    step_cost.saturating_add(4)
                } else {
                    step_cost
                }
            } else {
                step_cost
            };
            let next_g = cur.g_cost.saturating_add(eff_step + turn_cost + preference).saturating_add(extra);
            if next_g < g_best[n_idx] {
                g_best[n_idx] = next_g;
                parent[n_idx] = cur.state;
                let h = if !net_hints.corridors.is_empty() {
                    // Scale heuristic down proportionally when corridor bonus lowers edge costs
                    octile_heuristic(ux, uy, goal.1, goal.2, z, goal.0, h_via) / 2
                } else {
                    octile_heuristic(ux, uy, goal.1, goal.2, z, goal.0, h_via)
                };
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
                let eff_via_cost = if !net_hints.via_targets.is_empty()
                    && net_hints.near_preferred_via(grid.cell_to_world(gx, gy))
                {
                    (via_cost / 4).max(20)
                } else {
                    via_cost
                };
                for nz in 0..grid.layer_count() {
                    if nz == z {
                        continue;
                    }
                    let n_idx = grid.idx(nz, gx, gy);
                    let next_g = cur.g_cost.saturating_add(eff_via_cost).saturating_add(via_extra);
                    if next_g < g_best[n_idx] {
                        g_best[n_idx] = next_g;
                        parent[n_idx] = cur.state;
                        let h = if !net_hints.corridors.is_empty() {
                            octile_heuristic(gx, gy, goal.1, goal.2, nz, goal.0, h_via) / 2
                        } else {
                            octile_heuristic(gx, gy, goal.1, goal.2, nz, goal.0, h_via)
                        };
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

    if !found {
        return None;
    }

    let mut cells = Vec::new();
    let mut cur = pack_state(goal.0, goal.1, goal.2);
    let start_packed = pack_state(start.0, start.1, start.2);
    let mut had_soft_conflict = false;
    loop {
        let (z, gx, gy) = unpack_state(cur);
        if matches!(
            grid.trace_cell_status(z, gx, gy, net_id, true),
            CellStatus::SoftConflict { .. }
        ) {
            had_soft_conflict = true;
        }
        cells.push((z, gx, gy));
        if cur == start_packed {
            break;
        }
        let prev = parent[grid.idx(z, gx, gy)];
        if prev == u32::MAX {
            return None;
        }
        cur = prev;
    }
    cells.reverse();
    Some(AStarPath {
        cells,
        had_soft_conflict,
    })
}

/// Convert a 3D voxel cell path into simplified octilinear copper tracks + vias,
/// adding clean metric escape stubs to exact pad centers.
fn extract_geometry(
    grid: &VoxelGrid3D,
    conn: &RouteConnection,
    cells: &[(usize, usize, usize)],
    track_width_nm: i64,
    via_hole_nm: i64,
    via_diameter_nm: i64,
    tracks_out: &mut Vec<MaterializedTrack>,
    vias_out: &mut Vec<MaterializedVia>,
) {
    if cells.is_empty() {
        return;
    }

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
        if seg_start == 0 {
            pts.push(conn.from_pt);
        }
        for &(cz, gx, gy) in &cells[seg_start..i] {
            debug_assert_eq!(cz, z);
            let w = grid.cell_to_world(gx, gy);
            if pts.last() != Some(&w) {
                pts.push(w);
            }
        }
        if at_end && pts.last() != Some(&conn.to_pt) {
            pts.push(conn.to_pt);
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
    let trace_inflate_nm = (req.track_width_nm + 1) / 2 + req.clearance_nm;
    // Dynamic strokes are represented by their centre lines, so both
    // half-widths contribute to the minimum centre-to-centre distance.
    let trace_spacing_nm = req.track_width_nm + req.clearance_nm;
    let via_trace_spacing_nm = (req.via_diameter_nm + 1) / 2 + trace_inflate_nm;
    let via_radius_nm = (req.via_diameter_nm + 1) / 2 + req.clearance_nm;
    let via_clear_cells = ((via_radius_nm + grid.grid_nm - 1) / grid.grid_nm).max(1) as usize;

    // Intern all nets into 1..=4095
    let mut net_ids: HashMap<String, u16> = HashMap::new();
    let mut intern = |net: &str| -> u16 {
        if net.is_empty() {
            return 0;
        }
        if let Some(&id) = net_ids.get(net) {
            return id;
        }
        let next = (net_ids.len() + 1) as u16;
        if next > MAX_NET_ID {
            return 0;
        }
        net_ids.insert(net.to_string(), next);
        next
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

    // 2. Rasterize static obstacles
    for obs in &req.obstacles {
        let nid = intern(&obs.net);
        let flags = if nid == 0 { FLAG_SOLID } else { FLAG_TRACE };
        if obs.layer == 0 || obs.layer == 12 {
            grid.rasterize_base_rect_all_layers(obs.bounds, trace_inflate_nm, flags, nid);
        } else if let Some(z) = grid.layer_index(obs.layer) {
            grid.rasterize_base_rect(z, obs.bounds, trace_inflate_nm, flags, nid);
        }
    }

    // 3. Rasterize existing copper traces
    for line in &req.existing_lines {
        let nid = intern(&line.net);
        let flags = if nid == 0 { FLAG_SOLID } else { FLAG_TRACE };
        let rad = (line.width_nm / 2) + trace_inflate_nm;
        if let Some(z) = grid.layer_index(line.layer) {
            grid.rasterize_base_segment(z, line.a, line.b, rad, flags, nid);
        }
    }

    // Keep all foreign exclusions intact, including those inside a pad.
    for pad in &req.pads {
        let nid = intern(&pad.net);
        let flags = if nid == 0 { FLAG_PAD | FLAG_SOLID } else { FLAG_PAD };
        for z in 0..grid.layer_count() {
            if pad.layer == 12 || grid.layers[z] == pad.layer {
                grid.rasterize_base_rect(z, pad.bounds, trace_inflate_nm, flags, nid);
                grid.paint_preference(z, pad.bounds, Some((nid, trace_inflate_nm)));
            }
        }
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

    // Via penalty equivalent to ~2.0 mm detour so same-layer direct routes always win when unobstructed
    let via_cost = ((2_000_000 / grid.grid_nm).max(10) as u32) * 10;
    let node_budget = 180_000usize;

    // Negotiated congestion passes: 3 soft passes + 1 guaranteed collision-free hard pass
    let pass_schedule: [(bool, u32); 4] = [
        (true, 80),
        (true, 220),
        (true, 550),
        (false, 0),
    ];

    let mut final_paths: Vec<Option<Vec<(usize, usize, usize)>>> = vec![None; req.connections.len()];
    let mut final_reasons: Vec<Option<String>> = vec![None; req.connections.len()];
    let mut iterations_used = 0usize;

    for (pass_idx, &(allow_soft, soft_penalty)) in pass_schedule.iter().enumerate() {
        iterations_used = pass_idx + 1;
        grid.clear_dynamic();
        let mut any_soft = false;
        let mut touched = Vec::with_capacity(2048);

        for &ci in &order {
            let conn = &req.connections[ci];
            let nid = *net_ids.get(&conn.net).unwrap_or(&0);
            if nid == 0 {
                final_paths[ci] = None;
                final_reasons[ci] = Some("缺少有效网络名称".to_string());
                continue;
            }
            let z_from = match grid.layer_index(conn.from_layer) {
                Some(z) => z,
                None => {
                    final_paths[ci] = None;
                    final_reasons[ci] = Some(format!("起点层 {} 非可布信号层", conn.from_layer));
                    continue;
                }
            };
            let z_to = match grid.layer_index(conn.to_layer) {
                Some(z) => z,
                None => {
                    final_paths[ci] = None;
                    final_reasons[ci] = Some(format!("终点层 {} 非可布信号层", conn.to_layer));
                    continue;
                }
            };

            let start_xy = match find_escape_cell(&grid, z_from, conn.from_pt, nid, allow_soft) {
                Some(xy) => xy,
                None => {
                    final_paths[ci] = None;
                    final_reasons[ci] = Some("起点焊盘出口被周边器件或异网铜皮封堵".to_string());
                    continue;
                }
            };
            let goal_xy = match find_escape_cell(&grid, z_to, conn.to_pt, nid, allow_soft) {
                Some(xy) => xy,
                None => {
                    final_paths[ci] = None;
                    final_reasons[ci] = Some("目标焊盘入口被周边器件或异网铜皮封堵".to_string());
                    continue;
                }
            };

            let net_hints = NetHintView::for_net(&grid, &conn.net, &req.hints);

            if let Some(path) = route_single_astar(
                &grid,
                conn,
                (z_from, start_xy.0, start_xy.1),
                (z_to, goal_xy.0, goal_xy.1),
                nid,
                req.allow_vias,
                via_clear_cells,
                via_cost,
                allow_soft,
                soft_penalty,
                node_budget,
                &net_hints,
            ) {
                if path.had_soft_conflict {
                    any_soft = true;
                }
                // Stamp trace cells & via keepouts into dynamic grid
                for i in 0..path.cells.len() {
                    let (z, gx, gy) = path.cells[i];
                    grid.mark_dynamic_disk(z, gx, gy, trace_spacing_nm, FLAG_TRACE, nid, &mut touched);
                    if i > 0 && path.cells[i].0 != path.cells[i - 1].0 {
                        for vz in 0..grid.layer_count() {
                            grid.mark_dynamic_disk(vz, gx, gy, via_trace_spacing_nm, FLAG_VIA, nid, &mut touched);
                        }
                    }
                }
                final_paths[ci] = Some(path.cells);
                final_reasons[ci] = None;
            } else {
                final_paths[ci] = None;
                final_reasons[ci] = Some(if req.allow_vias && grid.layer_count() > 1 {
                    "同层与换层过孔路径均被阻挡，建议松开周边器件间距".to_string()
                } else {
                    "同层路径被异网阻挡，可开启多层过孔或调整器件位置".to_string()
                });
            }
        }

        let conflicts = grid.accumulate_congestion();
        if !allow_soft || (conflicts == 0 && !any_soft) {
            break;
        }
    }

    let mut tracks = Vec::new();
    let mut vias = Vec::new();
    let mut unresolved = Vec::new();

    let mut unresolved_segs: Vec<(PointNm, PointNm)> = Vec::new();
    for (ci, conn) in req.connections.iter().enumerate() {
        if let Some(cells) = &final_paths[ci] {
            extract_geometry(
                &grid,
                conn,
                cells,
                req.track_width_nm,
                req.via_hole_nm,
                req.via_diameter_nm,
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

    smooth::polish(req, &grid, &net_ids, &mut tracks, &vias);
    let coarse_map = req.map_spec.as_ref().map(|spec| {
        // The map must describe the final copper, including off-grid fanouts.
        grid.clear_dynamic();
        let mut touched = Vec::new();
        for track in &tracks {
            let z = grid.layer_index(track.layer).unwrap();
            smooth::sample_segment(track.a, track.b, grid.grid_nm, |p| {
                let (x, y) = grid.world_to_cell_clamped(p.x_nm, p.y_nm);
                grid.mark_dynamic_disk(z, x, y, trace_spacing_nm, FLAG_TRACE, net_ids[&track.net], &mut touched);
            });
        }
        for via in &vias {
            let (x, y) = grid.world_to_cell_clamped(via.x_nm, via.y_nm);
            for z in 0..grid.layer_count() {
                grid.mark_dynamic_disk(z, x, y, via_trace_spacing_nm, FLAG_VIA, net_ids[&via.net], &mut touched);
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
            via_clear_cells,
            &net_names,
        )
    });

    Ok(Route3DResult {
        tracks,
        vias,
        unresolved,
        memory_bytes: grid.memory_bytes(),
        iterations_used,
        coarse_map,
    })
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
            priority: 1,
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
                priority: 10,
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
                    from_pt: pads[0].center, to_pt: pads[1].center, from_bounds: pads[0].bounds, to_bounds: pads[1].bounds, priority: 5,
                },
                RouteConnection {
                    id: "cb".into(), net: "N_B".into(), from_layer: 1, to_layer: 1,
                    from_pt: pads[2].center, to_pt: pads[3].center, from_bounds: pads[2].bounds, to_bounds: pads[3].bounds, priority: 5,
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
                from_pt, to_pt, from_bounds, to_bounds, priority: 10,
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
                priority: 20,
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
}
