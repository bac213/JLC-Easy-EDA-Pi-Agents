use super::diagnose::InversionPair;
use super::geometry::{
    ceil_grid, floor_div_i64, via_barrel_points, via_position_clear_of_keepouts, NormalizedLane,
};
use super::types::{
    BusLayerPlan, BusPlanError, BusPlanRequest, LayerRun, PlanObjective, PlannedCrossing,
    PlannedLane, SearchStats, ViaAnchor,
};
use crate::{BoundsNm, PointNm};

#[derive(Debug, Clone)]
struct ViaJob {
    lane: usize,
    ordinal: usize,
    from_lidx: usize,
    to_lidx: usize,
    is_pol_swap: bool,
    offset_nm: i64,
    rank_in_gap: usize,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn schedule_crossings_and_vias(
    word: &[InversionPair],
    win_bounds: &[(i64, i64)],
    gap_ranks: &[Vec<usize>],
    gap_offsets: &[Vec<i64>],
    lane_events: &[Vec<usize>],
    event_colors: &[Vec<usize>],
    lanes: &[NormalizedLane],
    req: &BusPlanRequest,
    lower_bound_vias: usize,
    stats: &mut SearchStats,
) -> Result<BusLayerPlan, BusPlanError> {
    let k = lanes.len();
    let m = word.len();
    let g = req.frame.grid_nm;
    let h_base = req.frame.same_lane_via_gap_nm / 2;
    let u_via_min = req.frame.u_min_nm + req.frame.source_escape_band_nm;
    let u_via_max = req.frame.u_max_nm - req.frame.destination_end_margin_nm;

    // Build via jobs and per-lane ordered timeline items (node indices: 0..m = crossings, m..m+V = vias)
    let mut via_jobs: Vec<ViaJob> = Vec::new();
    let mut lane_via_nodes: Vec<Vec<usize>> = vec![Vec::new(); k];
    // For each lane, store (node_id, is_via, crossing_idx_opt)
    let mut lane_timeline: Vec<Vec<(usize, bool)>> = vec![Vec::new(); k];

    for l in 0..k {
        let nl = &lanes[l];
        let evs = &lane_events[l];
        let cols = &event_colors[l];
        let mut cur_col = nl.start_lidx;
        let mut ord = 0usize;
        let mut swapped = false;

        if evs.is_empty() {
            if nl.start_lidx != nl.end_lidx {
                let vid = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: ord,
                    from_lidx: nl.start_lidx,
                    to_lidx: nl.end_lidx,
                    is_pol_swap: nl.needs_pol_swap,
                    offset_nm: gap_offsets[l][0],
                    rank_in_gap: gap_ranks[l][0],
                });
                lane_via_nodes[l].push(vid);
                lane_timeline[l].push((vid, true));
            } else if nl.needs_pol_swap {
                let alt = (0..req.available_layers.len())
                    .find(|&c| c != nl.start_lidx && (nl.allowed_mask & (1u64 << c)) != 0)
                    .ok_or(BusPlanError::NoLayerAssignment)?;
                let v0 = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: 0,
                    from_lidx: nl.start_lidx,
                    to_lidx: alt,
                    is_pol_swap: true,
                    offset_nm: gap_offsets[l][0],
                    rank_in_gap: gap_ranks[l][0],
                });
                let v1 = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: 1,
                    from_lidx: alt,
                    to_lidx: nl.end_lidx,
                    is_pol_swap: false,
                    offset_nm: gap_offsets[l][0],
                    rank_in_gap: gap_ranks[l][0],
                });
                lane_via_nodes[l].push(v0);
                lane_via_nodes[l].push(v1);
                lane_timeline[l].push((v0, true));
                lane_timeline[l].push((v1, true));
            }
            continue;
        }

        for (ei, &cross_idx) in evs.iter().enumerate() {
            let target_col = cols[ei];
            if target_col != cur_col {
                let is_ps = nl.needs_pol_swap && !swapped;
                if is_ps {
                    swapped = true;
                }
                let vid = m + via_jobs.len();
                via_jobs.push(ViaJob {
                    lane: l,
                    ordinal: ord,
                    from_lidx: cur_col,
                    to_lidx: target_col,
                    is_pol_swap: is_ps,
                    offset_nm: gap_offsets[l][ei],
                    rank_in_gap: gap_ranks[l][ei],
                });
                ord += 1;
                lane_via_nodes[l].push(vid);
                lane_timeline[l].push((vid, true));
                cur_col = target_col;
            }
            lane_timeline[l].push((cross_idx, false));
        }
        if nl.end_lidx != cur_col {
            let is_ps = nl.needs_pol_swap && !swapped;
            if is_ps {
                swapped = true;
            }
            let vid = m + via_jobs.len();
            via_jobs.push(ViaJob {
                lane: l,
                ordinal: ord,
                from_lidx: cur_col,
                to_lidx: nl.end_lidx,
                is_pol_swap: is_ps,
                offset_nm: gap_offsets[l][evs.len()],
                rank_in_gap: gap_ranks[l][evs.len()],
            });
            lane_via_nodes[l].push(vid);
            lane_timeline[l].push((vid, true));
        }
        if nl.needs_pol_swap && !swapped {
            // Polarity swap requires an explicit extra dive even if crossings stayed on start layer
            let alt = (0..req.available_layers.len())
                .find(|&c| c != nl.end_lidx && (nl.allowed_mask & (1u64 << c)) != 0)
                .ok_or(BusPlanError::NoLayerAssignment)?;
            let last_gap = evs.len();
            let v0 = m + via_jobs.len();
            via_jobs.push(ViaJob {
                lane: l,
                ordinal: ord,
                from_lidx: nl.end_lidx,
                to_lidx: alt,
                is_pol_swap: true,
                offset_nm: gap_offsets[l][last_gap],
                rank_in_gap: gap_ranks[l][last_gap],
            });
            let v1 = m + via_jobs.len();
            via_jobs.push(ViaJob {
                lane: l,
                ordinal: ord + 1,
                from_lidx: alt,
                to_lidx: nl.end_lidx,
                is_pol_swap: false,
                offset_nm: gap_offsets[l][last_gap],
                rank_in_gap: gap_ranks[l][last_gap],
            });
            lane_via_nodes[l].push(v0);
            lane_via_nodes[l].push(v1);
            lane_timeline[l].push((v0, true));
            lane_timeline[l].push((v1, true));
        }
    }

    let n_nodes = m + via_jobs.len();
    let mut lb = vec![0i64; n_nodes];
    let mut ub = vec![0i64; n_nodes];
    for t in 0..m {
        lb[t] = win_bounds[t].0;
        ub[t] = win_bounds[t].1;
    }
    for vi in 0..via_jobs.len() {
        lb[m + vi] = u_via_min;
        ub[m + vi] = u_via_max;
    }

    let mut edges_fwd: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n_nodes];
    let mut edges_rev: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n_nodes];
    let mut indeg = vec![0usize; n_nodes];
    let mut add_edge = |u: usize, v: usize, sep: i64| {
        edges_fwd[u].push((v, sep));
        edges_rev[v].push((u, sep));
        indeg[v] += 1;
    };

    for l in 0..k {
        let tl = &lane_timeline[l];
        for w in tl.windows(2) {
            let (u, u_via) = w[0];
            let (v, v_via) = w[1];
            let sep = match (u_via, v_via) {
                (false, false) => 2 * g, // Haas steep turn 2G
                (true, false) => {
                    let p = word[v];
                    let extra = if lanes[p.i].base.is_diff_pair || lanes[p.j].base.is_diff_pair {
                        req.frame.pair_pitch_nm
                    } else {
                        0
                    };
                    h_base + extra
                }
                (false, true) => {
                    let p = word[u];
                    let extra = if lanes[p.i].base.is_diff_pair || lanes[p.j].base.is_diff_pair {
                        req.frame.pair_pitch_nm
                    } else {
                        0
                    };
                    h_base + extra
                }
                (true, true) => {
                    req.frame.same_lane_via_gap_nm
                        + if lanes[l].base.is_diff_pair { req.frame.pair_pitch_nm } else { 0 }
                }
            };
            add_edge(u, v, sep);
        }
        let dv_lane = req.frame.same_lane_via_gap_nm
            + if lanes[l].base.is_diff_pair { req.frame.pair_pitch_nm } else { 0 };
        for w in lane_via_nodes[l].windows(2) {
            add_edge(w[0], w[1], dv_lane);
        }
    }

    // Kahn topological order of the 1D difference-constraint DAG
    let mut q = std::collections::VecDeque::new();
    let mut topo_depth = vec![0usize; n_nodes];
    for i in 0..n_nodes {
        if indeg[i] == 0 {
            q.push_back(i);
        }
    }
    let mut topo = Vec::with_capacity(n_nodes);
    while let Some(u) = q.pop_front() {
        topo.push(u);
        for &(v, _) in &edges_fwd[u] {
            topo_depth[v] = topo_depth[v].max(topo_depth[u] + 1);
            indeg[v] -= 1;
            if indeg[v] == 0 {
                q.push_back(v);
            }
        }
    }
    if topo.len() != n_nodes {
        return Err(BusPlanError::NoCrossingOrder);
    }

    let tighten = |lb: &mut [i64], ub: &mut [i64]| -> Result<(), BusPlanError> {
        for &u in &topo {
            for &(v, sep) in &edges_fwd[u] {
                lb[v] = lb[v].max(lb[u].saturating_add(sep));
            }
        }
        for &v in topo.iter().rev() {
            for &(u, sep) in &edges_rev[v] {
                ub[u] = ub[u].min(ub[v].saturating_sub(sep));
            }
        }
        for vi in 0..via_jobs.len() {
            if lb[m + vi] > ub[m + vi] {
                return Err(BusPlanError::NoViaRoom {
                    lane: via_jobs[vi].lane,
                    ordinal: via_jobs[vi].ordinal,
                });
            }
        }
        for t in 0..m {
            if lb[t] > ub[t] {
                return Err(BusPlanError::NoCrossingOrder);
            }
        }
        Ok(())
    };

    tighten(&mut lb, &mut ub)?;

    // Place vias in topological / even-odd staggered column order
    let mut via_order: Vec<usize> = (0..via_jobs.len()).collect();
    via_order.sort_by_key(|&vi| {
        let j = &via_jobs[vi];
        let band = if g > 0 { floor_div_i64(lb[m + vi], (6 * g).max(1)) } else { 0 };
        (topo_depth[m + vi], band, j.rank_in_gap % 2, j.rank_in_gap, j.lane, j.ordinal)
    });

    let vv_sq = i128::from(req.frame.via_center_gap_nm) * i128::from(req.frame.via_center_gap_nm);
    let mut placed_barrels: Vec<PointNm> = Vec::new();
    let mut anchors: Vec<Option<ViaAnchor>> = vec![None; via_jobs.len()];

    for vi in via_order {
        tighten(&mut lb, &mut ub)?;
        let job = &via_jobs[vi];
        let nl = &lanes[job.lane];
        let u_lo = lb[m + vi];
        let u_hi = ub[m + vi];
        let mut chosen: Option<(i64, PointNm, Vec<PointNm>, i64)> = None;

        let mut try_cand = |cand_u: i64| -> Result<bool, BusPlanError> {
            stats.via_candidates += 1;
            let (center, barrels, du) = via_barrel_points(
                &req.frame,
                cand_u,
                job.offset_nm,
                nl.base.is_diff_pair,
                job.is_pol_swap,
            )?;
            if !via_position_clear_of_keepouts(&barrels, req) {
                return Ok(false);
            }
            for &bp in &barrels {
                for &ep in &placed_barrels {
                    let dx = i128::from(bp.x_nm) - i128::from(ep.x_nm);
                    let dy = i128::from(bp.y_nm) - i128::from(ep.y_nm);
                    if dx * dx + dy * dy < vv_sq {
                        return Ok(false);
                    }
                }
            }
            chosen = Some((cand_u, center, barrels, du));
            Ok(true)
        };

        let mut u = ceil_grid(u_lo, g);
        if u > u_hi {
            if !try_cand(u_lo)? && u_hi != u_lo {
                let _ = try_cand(u_hi)?;
            }
        } else {
            while u <= u_hi {
                if try_cand(u)? {
                    break;
                }
                u += g;
            }
        }

        let Some((u_pick, center, barrels, du)) = chosen else {
            return Err(BusPlanError::NoViaRoom {
                lane: job.lane,
                ordinal: job.ordinal,
            });
        };
        lb[m + vi] = u_pick;
        ub[m + vi] = u_pick;
        placed_barrels.extend(barrels);
        anchors[vi] = Some(ViaAnchor {
            lane_index: job.lane,
            ordinal: job.ordinal,
            u_nm: u_pick,
            x_nm: center.x_nm,
            y_nm: center.y_nm,
            from_layer: req.available_layers[job.from_lidx],
            to_layer: req.available_layers[job.to_lidx],
            radius_nm: req.frame.via_diameter_nm / 2,
            pair_barrel_offset_nm: du,
            hard: true,
        });
    }

    // Lock crossings sequentially in topological order
    tighten(&mut lb, &mut ub)?;
    let mut cross_u = vec![0i64; m];
    for &u_node in &topo {
        if u_node < m {
            let snapped = ceil_grid(lb[u_node], g);
            let pick = if snapped <= ub[u_node] { snapped } else { lb[u_node] };
            lb[u_node] = pick;
            ub[u_node] = pick;
            cross_u[u_node] = pick;
            for &(v, sep) in &edges_fwd[u_node] {
                lb[v] = lb[v].max(pick.saturating_add(sep));
            }
        }
    }

    // Assemble final crossings, vias, runs, and objective
    let vias: Vec<ViaAnchor> = anchors.into_iter().map(|a| a.unwrap()).collect();
    let mut lane_ev_pos = vec![0usize; k];
    let mut crossings = Vec::with_capacity(m);
    for t in 0..m {
        let pair = word[t];
        let pi = lane_ev_pos[pair.i];
        let pj = lane_ev_pos[pair.j];
        lane_ev_pos[pair.i] += 1;
        lane_ev_pos[pair.j] += 1;
        let li = req.available_layers[event_colors[pair.i][pi]];
        let lj = req.available_layers[event_colors[pair.j][pj]];
        let static_lane = if lane_via_nodes[pair.i].is_empty() { pair.i } else { pair.j };
        let moving_lane = if static_lane == pair.i { pair.j } else { pair.i };
        crossings.push(PlannedCrossing {
            pair,
            u_nm: cross_u[t],
            static_lane,
            moving_lane,
            layer_i: li,
            layer_j: lj,
        });
    }

    let mut planned_lanes = Vec::with_capacity(k);
    let mut planar_backbone = Vec::new();
    let mut total_changes = 0usize;
    let mut total_barrels = 0usize;
    let mut over_two = 0usize;

    for l in 0..k {
        let nl = &lanes[l];
        let v_idxs: Vec<usize> = lane_via_nodes[l].iter().map(|&nid| nid - m).collect();
        let n_changes = v_idxs.len();
        let is_backbone = n_changes == 0;
        if is_backbone {
            planar_backbone.push(l);
        }
        total_changes += n_changes;
        total_barrels += n_changes * if nl.base.is_diff_pair { 2 } else { 1 };
        if n_changes > 2 {
            over_two += n_changes - 2;
        }

        // Build LayerRuns with exact precomputed board corridor_bounds (E3)
        let mut runs = Vec::new();
        let mut cur_u = req.frame.u_min_nm;
        let mut cur_layer = nl.base.start_layer;
        let half_corr = req.frame.lane_width_nm / 2
            + req.frame.clearance_nm
            + if nl.base.is_diff_pair { req.frame.pair_pitch_nm / 2 } else { 0 };
        let mut gap_cursor = 0usize;
        let mut emit_run = |u_lo: i64, u_hi: i64, layer: i32, off_min: i64, off_max: i64, off_rep: i64| -> Result<(), BusPlanError> {
            let c0 = req.frame.axis.project_point(req.frame.origin, u_lo, off_min - half_corr)?;
            let c1 = req.frame.axis.project_point(req.frame.origin, u_lo, off_max + half_corr)?;
            let c2 = req.frame.axis.project_point(req.frame.origin, u_hi, off_min - half_corr)?;
            let c3 = req.frame.axis.project_point(req.frame.origin, u_hi, off_max + half_corr)?;
            let bounds = BoundsNm {
                min_x_nm: c0.x_nm.min(c1.x_nm).min(c2.x_nm).min(c3.x_nm),
                min_y_nm: c0.y_nm.min(c1.y_nm).min(c2.y_nm).min(c3.y_nm),
                max_x_nm: c0.x_nm.max(c1.x_nm).max(c2.x_nm).max(c3.x_nm),
                max_y_nm: c0.y_nm.max(c1.y_nm).max(c2.y_nm).max(c3.y_nm),
            };
            runs.push(LayerRun {
                u_lo_nm: u_lo,
                u_hi_nm: u_hi,
                offset_nm: off_rep,
                layer,
                corridor_bounds: bounds,
            });
            Ok(())
        };

        let mut run_off_min = gap_offsets[l][0];
        let mut run_off_max = gap_offsets[l][0];
        let mut run_off_rep = gap_offsets[l][0];
        for &(nid, is_via) in &lane_timeline[l] {
            if is_via {
                let va = &vias[nid - m];
                emit_run(cur_u, va.u_nm, cur_layer, run_off_min, run_off_max, run_off_rep)?;
                cur_u = va.u_nm;
                cur_layer = va.to_layer;
                let off_now = gap_offsets[l][gap_cursor.min(gap_offsets[l].len() - 1)];
                run_off_min = off_now;
                run_off_max = off_now;
                run_off_rep = off_now;
            } else {
                gap_cursor += 1;
                let off_next = gap_offsets[l][gap_cursor.min(gap_offsets[l].len() - 1)];
                run_off_min = run_off_min.min(off_next);
                run_off_max = run_off_max.max(off_next);
            }
        }
        emit_run(cur_u, req.frame.u_max_nm, cur_layer, run_off_min, run_off_max, run_off_rep)?;

        planned_lanes.push(PlannedLane {
            lane_index: l,
            lane_id: nl.base.id.clone(),
            net: nl.base.net.clone(),
            backbone: is_backbone,
            allowed_layer_mask: nl.allowed_mask,
            runs,
            via_indices: v_idxs,
        });
    }

    Ok(BusLayerPlan {
        frame: req.frame,
        permutation: lanes.iter().map(|nl| nl.base.end_rank).collect(),
        planar_backbone,
        crossings,
        lanes: planned_lanes,
        vias,
        objective: PlanObjective {
            layer_changes: total_changes,
            physical_barrels: total_barrels,
            over_two_via_charge: over_two,
            soft_cut_charge: 0,
            lower_bound_vias,
        },
        stats: *stats,
        optimality_proved: false,
    })
}
