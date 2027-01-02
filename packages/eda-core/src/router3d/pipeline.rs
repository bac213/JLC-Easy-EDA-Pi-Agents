use super::astar::{route_single_astar, step_dir_mask, AStarOutcome};
use super::geometry::{extract_geometry, split_tracks_at_junctions, RoutedCellPath};
use super::grid::{build_disk_offsets, find_escape_cells, trace_disk_status};
use super::hints::NetHintView;
use super::smooth;
use super::types::{Route3DRequest, Route3DResult, RouteHint3D, UnresolvedRoute};
use crate::pathfinder::{
    build_exact_conflict_witnesses, compute_cell_component_overflow, verify_final_copper_spatial,
    CongestionHeatmapV2, OfflineScheduleTable, ScheduleTier, TracePrimitive, ViaPrimitive,
};
use crate::voxel3d::{
    CellStatus, VoxelGrid3D, FLAG_PAD, FLAG_SOLID, FLAG_TRACE, FLAG_VIA, MAX_NET_ID,
};
use crate::{BoundsNm, PointNm};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::{Duration, Instant};

fn dsu_find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

/// Run multi-layer 3D materialized routing with PathFinder negotiated congestion.
pub fn route_3d_materialized(req: &Route3DRequest) -> Result<Route3DResult, String> {
    route_3d_materialized_with_budget(req, None)
}

/// Run multi-layer 3D materialized routing with an optional soft wall-clock time budget (ms).
/// When the budget elapses, routing stops cleanly between connections/rounds and returns the best
/// conflict-free partial routing state found so far instead of running until external process kill.
pub fn route_3d_materialized_with_budget(
    req: &Route3DRequest,
    time_budget_ms: Option<u64>,
) -> Result<Route3DResult, String> {
    let deadline: Option<Instant> = time_budget_ms
        .filter(|&ms| ms > 0)
        .map(|ms| Instant::now() + Duration::from_millis(ms));
    let is_deadline_hit = || deadline.is_some_and(|d| Instant::now() >= d);
    let mut budget_stopped = false;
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
    let via_pad_radius_nm = (min_via_diameter_nm + 1) / 2;
    let pth_drill_via_margin_nm = base_clearance_nm.max(350_000);
    for obs in &req.obstacles {
        let nid = intern(&obs.net);
        let flags = if nid == 0 { FLAG_SOLID } else { FLAG_TRACE };
        // Layer 0 (multi), 11 (board outline/cutout void), and 12 (through-hole/all-layer) block every copper layer.
        if obs.layer == 0 || obs.layer == 11 || obs.layer == 12 {
            grid.rasterize_base_rect_all_layers(obs.bounds, trace_inflate_nm, flags, nid);
            // Mechanical drill-to-drill guard: forbid placing new vias too close to cutouts, NPTH
            // holes/slots, mounting holes, or existing vias — even when on the same net!
            if obs.layer == 11 || obs.layer == 12 {
                let hole_margin = if nid == 0 || obs.layer == 11 {
                    pth_drill_via_margin_nm
                } else {
                    base_clearance_nm.max(250_000)
                };
                grid.mark_via_forbidden_rect(obs.bounds, via_pad_radius_nm + hole_margin);
            }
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
    // and strictly forbid through-hole vias on/overlapping any physical pad (Via-in-Pad ban)
    // plus enforce extra mechanical drill-to-drill margin around all PTH / slotted pads (layer == 12)
    // even when same-net (e.g. GND via near Type-C plated shell slot J1.14).
    for pad in &req.pads {
        let nid = intern(&pad.net);
        let flags = if nid == 0 { FLAG_PAD | FLAG_SOLID } else { FLAG_PAD };
        let extra_margin = if pad.layer == 12 { pth_drill_via_margin_nm } else { 0 };
        grid.mark_via_forbidden_rect(pad.bounds, via_pad_radius_nm + extra_margin);
        for z in 0..grid.layer_count() {
            if pad.layer == 12 || grid.layers[z] == pad.layer {
                grid.rasterize_base_rect(z, pad.bounds, trace_inflate_nm, flags, nid);
                grid.paint_preference(z, pad.bounds, Some((nid, trace_inflate_nm)));
            }
        }
    }
    for (ci, conn) in req.connections.iter().enumerate() {
        let c_via_pad_r = (conn_via_diameters_nm[ci] + 1) / 2;
        let from_extra = if conn.from_layer == 12 { pth_drill_via_margin_nm } else { 0 };
        let to_extra = if conn.to_layer == 12 { pth_drill_via_margin_nm } else { 0 };
        grid.mark_via_forbidden_rect(conn.from_bounds, c_via_pad_r + from_extra);
        grid.mark_via_forbidden_rect(conn.to_bounds, c_via_pad_r + to_extra);
    }
    for hint in &req.hints {
        match hint {
            RouteHint3D::Body { layer, bounds } => {
                if let Some(z) = grid.layer_index(*layer) {
                    grid.paint_preference(z, *bounds, None);
                }
            }
            RouteHint3D::SoftKeepout { layer, bounds, allow_net, penalty } => {
                let allow_nid = intern(allow_net);
                let pen = (*penalty).clamp(1, 250) as u8;
                if *layer == 0 || *layer == 12 {
                    for z in 0..grid.layer_count() {
                        grid.paint_soft_keepout(z, *bounds, allow_nid, pen);
                    }
                } else if let Some(z) = grid.layer_index(*layer) {
                    grid.paint_soft_keepout(z, *bounds, allow_nid, pen);
                }
            }
            _ => {}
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
     -> (Vec<Option<RoutedCellPath>>, Vec<Option<String>>, usize, bool) {
        g.clear_dynamic();
        let mut pass_paths: Vec<Option<RoutedCellPath>> = vec![None; req.connections.len()];
        let mut pass_reasons: Vec<Option<String>> = vec![None; req.connections.len()];
        let mut touched = Vec::with_capacity(2048);
        let mut budget_failures = 0usize;
        let mut timed_out = false;
        let mut dsu_parent: Vec<usize> = (0..total_nodes).collect();
        let mut comp_cells: Vec<Vec<((usize, usize, usize), u8)>> = vec![Vec::new(); total_nodes];

        for (step_idx, &ci) in pass_order.iter().enumerate() {
            if step_idx > 0 && is_deadline_hit() {
                timed_out = true;
                for &rem_ci in &pass_order[step_idx..] {
                    if pass_paths[rem_ci].is_none() && pass_reasons[rem_ci].is_none() {
                        pass_reasons[rem_ci] = Some(
                            "[TimeBudgetExceeded] 达到路由软时间预算上限，已优雅停止并保留当前已布通结果"
                                .to_string(),
                        );
                    }
                }
                break;
            }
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
            let dist_cells = (((conn.from_pt.x_nm - conn.to_pt.x_nm).abs()
                + (conn.from_pt.y_nm - conn.to_pt.y_nm).abs())
                / g.grid_nm.max(1)) as usize;
            let conn_node_budget = node_budget.max(dist_cells.saturating_mul(320).min(650_000));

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
                conn_node_budget,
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
        (pass_paths, pass_reasons, budget_failures, timed_out)
    };

    // Pass 0: Hard-only fast path verified by exact 2x-nm conflict witnesses.
    // Clean boards (including legal 1.25x parallel buses) finish in 1 single pass with zero false congestion!
    let (p0_paths, p0_reasons, _, p0_timed_out) = run_pass(&mut grid, &order, false, 0);
    if p0_timed_out {
        budget_stopped = true;
    }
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

    // Only enter 8-round PathFinder negotiated congestion if Pass 0 had unresolved nets or exact witnesses
    // and we still have remaining soft time budget.
    if (best_score.0 > 0 || best_witnesses > 0) && !budget_stopped && !is_deadline_hit() {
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
            if is_deadline_hit() {
                budget_stopped = true;
                break;
            }
            iterations_used = round + 1;
            grid.decay_congestion(tier.rho_num8.min(8) as u8);

            let mut dyn_order = order.clone();
            sort_dynamic(&mut dyn_order, &fail_streak);

            // 1) Soft negotiation pass with escalating present penalty modulated by OfflineScheduleTable
            let eff_soft_pen = (((base_soft_pen as u64 * tier.a_mult_q8 as u64) >> 8) as u32)
                .clamp(80, 1800);
            let (soft_paths, soft_reasons, soft_budget_fails, soft_timed_out) =
                run_pass(&mut grid, &dyn_order, true, eff_soft_pen);
            if soft_timed_out || is_deadline_hit() {
                budget_stopped = true;
                break;
            }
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
            let (hard_paths, hard_reasons, _, hard_timed_out) =
                run_pass(&mut grid, &hard_order, false, 0);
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
            if hard_timed_out || is_deadline_hit() {
                budget_stopped = true;
                break;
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
        budget_stopped,
    })
}

