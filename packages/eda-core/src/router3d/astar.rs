use super::grid::trace_disk_status;
use super::hints::NetHintView;
use super::types::RouteConnection;
use crate::voxel3d::{CellStatus, VoxelGrid3D};
use crate::BoundsNm;
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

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

pub(super) struct AStarPath {
    pub(super) cells: Vec<(usize, usize, usize)>, // (z, gx, gy)
}

pub(super) enum AStarOutcome {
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
pub(super) fn step_dir_mask(dx: isize, dy: isize) -> u8 {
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

pub(super) fn route_single_astar(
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
    // If exact A* exhausts node_budget on a huge cross-board multi-via detour, cascade through
    // cell-only (`stride=1`) planar-weighted passes:
    //  - Pass 2: forward `w_plane = 1.80` (fast near-optimal convergence for moderate detours);
    //  - Pass 3: REVERSE-DIRECTION `goals -> starts` at `w_plane = 6.00` — defeats deep asymmetric
    //    concave IC-bank pockets without flooding the entire rectangle behind tall obstacle walls
    //    (at low `w <= 2.2`, `(w-1)*D < (w+1)*H` still floods D×H×layers voxels before turning the corner!);
    //  - Pass 4: forward `w_plane = 6.00` (symmetric partner when `goals` is inside a concave pocket);
    //  - Pass 5: reverse `w_plane = 15.00` greedy-guided last resort for massive cross-board mazes.
    if matches!(exact, AStarOutcome::BudgetExceeded { .. }) && node_budget >= 4_000 {
        let weighted_fwd = route_single_astar_impl(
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
            80, // planar w = 1.80, cell-only state space (9x smaller!)
        );
        if !matches!(weighted_fwd, AStarOutcome::BudgetExceeded { .. }) {
            return weighted_fwd;
        }

        // Pass 3: Reverse-direction `goals -> starts` (`w_plane = 6.00`) to defeat concave traps!
        let mut rev_conn = conn.clone();
        std::mem::swap(&mut rev_conn.from_layer, &mut rev_conn.to_layer);
        std::mem::swap(&mut rev_conn.from_pt, &mut rev_conn.to_pt);
        std::mem::swap(&mut rev_conn.from_bounds, &mut rev_conn.to_bounds);
        let escape_budget = node_budget.clamp(120_000, 360_000);
        let rev_outcome = route_single_astar_impl(
            grid,
            &rev_conn,
            goals,
            starts,
            goal_trunk_dirs,
            start_trunk_dirs,
            net_id,
            allow_vias,
            via_clear_cells,
            via_cost,
            allow_soft,
            soft_penalty,
            escape_budget,
            net_hints,
            extra_offsets,
            500, // planar w = 6.00: local diamond wave instead of full start-to-wall rectangle flood
        );
        match rev_outcome {
            AStarOutcome::Found(mut path) => {
                path.cells.reverse();
                return AStarOutcome::Found(path);
            }
            AStarOutcome::NoPath => return AStarOutcome::NoPath,
            AStarOutcome::BudgetExceeded { .. } => {}
        }

        if node_budget >= 20_000 {
            // Pass 4: Forward-direction `w_plane = 6.00` (symmetric rescue when `goals` is in a pocket).
            let fwd_escape = route_single_astar_impl(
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
                escape_budget,
                net_hints,
                extra_offsets,
                500, // planar w = 6.00
            );
            if !matches!(fwd_escape, AStarOutcome::BudgetExceeded { .. }) {
                return fwd_escape;
            }

            // Pass 5: Last-resort reverse heavy-greedy (`w_plane = 15.00`) for extreme double-concave mazes.
            let rev_greedy = route_single_astar_impl(
                grid,
                &rev_conn,
                goals,
                starts,
                goal_trunk_dirs,
                start_trunk_dirs,
                net_id,
                allow_vias,
                via_clear_cells,
                via_cost,
                allow_soft,
                soft_penalty,
                escape_budget.max(300_000),
                net_hints,
                extra_offsets,
                1400, // planar w = 15.00 (near-GBFS wave while keeping g-cost tie-break & soft conflict avoidance)
            );
            return match rev_greedy {
                AStarOutcome::Found(mut path) => {
                    path.cells.reverse();
                    AStarOutcome::Found(path)
                }
                other => other,
            };
        }
        return weighted_fwd;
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
    // Weighted A* (inadmissible heuristic, `weight_pct > 0`) MUST track a closed set so already-expanded
    // cells are never re-opened exponentially (`O(2^N)` pop blowup causing false `BudgetExceeded`!).
    let mut closed = if weight_pct > 0 {
        vec![false; total_states]
    } else {
        Vec::new()
    };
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
        if weight_pct > 0 {
            if closed[cur_st] {
                continue;
            }
            closed[cur_st] = true;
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
            if !n_is_goal && !n_in_pad {
                preference = preference.saturating_add(grid.soft_keepout_cost(z, ux, uy, net_id));
            }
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
            if weight_pct > 0 && closed[next_st] {
                continue;
            }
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
                    if weight_pct > 0 && closed[next_st] {
                        continue;
                    }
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
