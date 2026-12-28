use super::diagnose::{diagnose_bus_window, BusLane, BusReject, InversionPair};
use super::geometry::NormalizedLane;
use super::layers::{compute_exact_lower_bounds, solve_layers_for_reduced_word};
use super::types::{BusLayerPlan, BusPlanError, BusPlanRequest, SearchStats, MAX_BUS_PLAN_LANES};
use std::collections::{BTreeMap, BTreeSet};

/// Pure-safe-Rust BGA-to-BGA multi-layer crossing-order, layer-assignment, and via-anchor planner.
pub fn plan_bus_layers_and_vias(req: &BusPlanRequest) -> Result<BusLayerPlan, BusPlanError> {
    if req.lanes.is_empty() {
        return Err(BusPlanError::EmptyBus);
    }
    let k = req.lanes.len();
    if k > MAX_BUS_PLAN_LANES {
        return Err(BusPlanError::TooManyLanes {
            count: k,
            max: MAX_BUS_PLAN_LANES,
        });
    }
    if req.available_layers.is_empty() || req.available_layers.len() > 64 {
        return Err(BusPlanError::InvalidFrame(
            "available_layers must have 1..=64 unique copper layers".into(),
        ));
    }
    let mut layer_to_idx: BTreeMap<i32, usize> = BTreeMap::new();
    for (idx, &lid) in req.available_layers.iter().enumerate() {
        if layer_to_idx.insert(lid, idx).is_some() {
            return Err(BusPlanError::InvalidFrame(format!("duplicate layer ID {lid}")));
        }
    }

    // Validate frame geometry & Haas parameters
    let f = &req.frame;
    f.axis.validate()?;
    if f.u_max_nm <= f.u_min_nm
        || f.grid_nm <= 0
        || f.router_grid_nm <= 0
        || f.lane_pitch_nm <= 0
        || f.lane_width_nm <= 0
        || f.clearance_nm < 0
        || f.pair_pitch_nm <= 0
        || f.via_diameter_nm <= 0
        || f.via_hole_nm < 0
        || f.via_hole_nm > f.via_diameter_nm
        || f.via_center_gap_nm <= 0
        || f.same_lane_via_gap_nm <= 0
        || f.source_escape_band_nm < 0
        || f.destination_end_margin_nm < 0
    {
        return Err(BusPlanError::InvalidFrame("non-positive frame or via geometry".into()));
    }

    // Stage A: validate permutation & build normalized lanes ordered by start_rank
    let base_lanes: Vec<BusLane> = req.lanes.iter().map(|l| l.base.clone()).collect();
    let diag = diagnose_bus_window(&base_lanes, &req.available_layers).map_err(|e| match e {
        BusReject::EmptyBus => BusPlanError::EmptyBus,
        BusReject::DuplicateLaneId(s) => BusPlanError::InvalidPermutation(format!("duplicate lane {s}")),
        BusReject::InvalidPermutation(s) => BusPlanError::InvalidPermutation(s),
        BusReject::InsufficientLayers => BusPlanError::NoLayerAssignment,
    })?;

    let all_layers_mask: u64 = if req.available_layers.len() == 64 {
        u64::MAX
    } else {
        (1u64 << req.available_layers.len()) - 1
    };
    let global_mask = if req.transition.global_allowed_layer_mask == 0 {
        all_layers_mask
    } else {
        req.transition.global_allowed_layer_mask & all_layers_mask
    };

    let mut by_start: Vec<Option<NormalizedLane>> = vec![None; k];
    for pl in &req.lanes {
        let s_idx = *layer_to_idx
            .get(&pl.base.start_layer)
            .ok_or(BusPlanError::UnsupportedLayer(pl.base.start_layer))?;
        let e_idx = *layer_to_idx
            .get(&pl.base.end_layer)
            .ok_or(BusPlanError::UnsupportedLayer(pl.base.end_layer))?;
        let eff_mask = if pl.allowed_layer_mask == 0 {
            global_mask
        } else {
            pl.allowed_layer_mask & all_layers_mask
        };
        if (eff_mask & (1u64 << s_idx)) == 0 || (eff_mask & (1u64 << e_idx)) == 0 {
            return Err(BusPlanError::NoLayerAssignment);
        }
        let needs_pol_swap = pl.base.is_diff_pair && pl.base.start_polarity_cw != pl.base.end_polarity_cw;
        by_start[pl.base.start_rank] = Some(NormalizedLane {
            base: pl.base.clone(),
            start_lidx: s_idx,
            end_lidx: e_idx,
            allowed_mask: eff_mask,
            needs_pol_swap,
        });
    }
    let norm_lanes: Vec<NormalizedLane> = by_start.into_iter().map(|o| o.unwrap()).collect();

    // Early physical via-room check for lanes that strictly require >= 1 or >= 2 vias
    let trunk_via_span = (f.u_max_nm - f.destination_end_margin_nm)
        - (f.u_min_nm + f.source_escape_band_nm);
    for (l, nl) in norm_lanes.iter().enumerate() {
        let min_vias = if nl.start_lidx != nl.end_lidx {
            1
        } else if nl.needs_pol_swap {
            2
        } else {
            0
        };
        if min_vias >= 1 && trunk_via_span < 0 {
            return Err(BusPlanError::NoViaRoom { lane: l, ordinal: 0 });
        }
        if min_vias >= 2 {
            let need_span = f.same_lane_via_gap_nm
                + if nl.base.is_diff_pair { f.pair_pitch_nm } else { 0 };
            if trunk_via_span < need_span {
                return Err(BusPlanError::NoViaRoom { lane: l, ordinal: 1 });
            }
        }
    }

    // Build crossing windows map for every inversion pair
    let inv_set: BTreeSet<InversionPair> = diag.inversions.iter().copied().collect();
    let default_win_lo = f.u_min_nm + f.source_escape_band_nm;
    let default_win_hi = f.u_max_nm - f.destination_end_margin_nm;
    let mut win_map: BTreeMap<InversionPair, (i64, i64)> = BTreeMap::new();
    for &p in &diag.inversions {
        win_map.insert(p, (default_win_lo, default_win_hi));
    }
    for &w in &req.crossing_windows {
        if w.i >= w.j || w.j >= k || w.u_lo_nm > w.u_hi_nm {
            return Err(BusPlanError::InvalidFrame(format!(
                "invalid crossing window ({}, {}) [{}, {}]",
                w.i, w.j, w.u_lo_nm, w.u_hi_nm
            )));
        }
        let pair = InversionPair { i: w.i, j: w.j };
        if !inv_set.contains(&pair) {
            return Err(BusPlanError::InvalidFrame(format!(
                "crossing window ({}, {}) is not an inversion pair",
                w.i, w.j
            )));
        }
        let lo = w.u_lo_nm.max(f.u_min_nm);
        let hi = w.u_hi_nm.min(f.u_max_nm);
        if lo > hi {
            return Err(BusPlanError::NoCrossingOrder);
        }
        win_map.insert(pair, (lo, hi));
    }
    for &(lo, hi) in win_map.values() {
        if lo > hi {
            return Err(BusPlanError::NoCrossingOrder);
        }
    }

    let (lb_vias, lb_barrels) = compute_exact_lower_bounds(&norm_lanes, req.available_layers.len());
    let mut stats = SearchStats {
        crossing_states: 0,
        layer_states: 0,
        via_candidates: 0,
        backtracks: 0,
    };

    let mut best_plan: Option<BusLayerPlan> = None;
    let mut last_via_err: Option<BusPlanError> = None;
    let mut crossing_budget_hit = false;
    let mut layer_budget_hit = false;
    let mut valid_orders_found = 0usize;

    // Stage B: DFS reduced-word enumeration with Papi adjacency + window lookahead pruning
    let max_c_states = req.max_crossing_states.max(1);
    let m_total = diag.inversions.len();
    let sep_cross = 2 * f.grid_nm;
    let perm = &diag.permutation;

    struct WordSearch<'a> {
        perm: &'a [usize],
        win_map: &'a BTreeMap<InversionPair, (i64, i64)>,
        norm_lanes: &'a [NormalizedLane],
        req: &'a BusPlanRequest,
        m_total: usize,
        sep_cross: i64,
        max_c_states: usize,
        lb_vias: usize,
        lb_barrels: usize,
        best_plan: &'a mut Option<BusLayerPlan>,
        last_via_err: &'a mut Option<BusPlanError>,
        stats: &'a mut SearchStats,
        crossing_budget_hit: &'a mut bool,
        layer_budget_hit: &'a mut bool,
        valid_orders_found: &'a mut usize,
    }

    fn dfs_words(
        ws: &mut WordSearch<'_>,
        order: &mut [usize],
        lane_min_u: &[i64],
        word: &mut Vec<InversionPair>,
        word_wins: &mut Vec<(i64, i64)>,
    ) {
        if *ws.crossing_budget_hit {
            return;
        }
        // Early stop if mathematical lower bound already proved
        if let Some(ref bp) = ws.best_plan {
            if bp.objective.physical_barrels <= ws.lb_barrels
                && bp.objective.layer_changes <= ws.lb_vias
                && bp.objective.over_two_via_charge == 0
            {
                return;
            }
        }
        ws.stats.crossing_states += 1;
        if ws.stats.crossing_states > ws.max_c_states {
            *ws.crossing_budget_hit = true;
            return;
        }

        if word.len() == ws.m_total {
            *ws.valid_orders_found += 1;
            solve_layers_for_reduced_word(
                word,
                word_wins,
                ws.norm_lanes,
                ws.req,
                ws.lb_vias,
                ws.lb_barrels,
                ws.best_plan,
                ws.last_via_err,
                ws.stats,
                ws.layer_budget_hit,
            );
            return;
        }

        // Collect all currently adjacent inverted pairs (guaranteed valid Papi reduced-word transitions)
        let mut cands: Vec<(i64, i64, usize, InversionPair)> = Vec::new();
        for pos in 0..(order.len() - 1) {
            let a = order[pos];
            let b = order[pos + 1];
            if a < b && ws.perm[a] > ws.perm[b] {
                let pair = InversionPair { i: a, j: b };
                let (wlo, whi) = ws.win_map[&pair];
                let earliest = wlo.max(lane_min_u[a]).max(lane_min_u[b]);
                if earliest <= whi {
                    cands.push((whi, earliest, pos, pair));
                }
            }
        }
        cands.sort_by_key(|&(whi, earliest, _, p)| (whi, earliest, p.i, p.j));

        for (_, earliest, pos, pair) in cands {
            let (wlo, whi) = ws.win_map[&pair];
            let next_u = earliest.saturating_add(ws.sep_cross);
            // Lookahead check: ensure no remaining unplaced crossing sharing pair.i or pair.j is already infeasible
            let mut lookahead_ok = true;
            for (&rp, &(_, rhi)) in ws.win_map {
                if rp != pair && (rp.i == pair.i || rp.j == pair.i || rp.i == pair.j || rp.j == pair.j) {
                    // Check if rp hasn't happened yet (i.e., rp.i appears before rp.j in current `order`)
                    let pi = order.iter().position(|&x| x == rp.i).unwrap();
                    let pj = order.iter().position(|&x| x == rp.j).unwrap();
                    if pi < pj && next_u > rhi {
                        lookahead_ok = false;
                        break;
                    }
                }
            }
            if !lookahead_ok {
                ws.stats.backtracks += 1;
                continue;
            }

            let mut next_min_u = lane_min_u.to_vec();
            next_min_u[pair.i] = next_u;
            next_min_u[pair.j] = next_u;
            order.swap(pos, pos + 1);
            word.push(pair);
            word_wins.push((wlo, whi));

            dfs_words(ws, order, &next_min_u, word, word_wins);

            word.pop();
            word_wins.pop();
            order.swap(pos, pos + 1);

            if *ws.crossing_budget_hit {
                return;
            }
        }
    }

    let mut init_order: Vec<usize> = (0..k).collect();
    let init_min_u = vec![f.u_min_nm; k];
    let mut word = Vec::with_capacity(m_total);
    let mut word_wins = Vec::with_capacity(m_total);

    let mut ws = WordSearch {
        perm,
        win_map: &win_map,
        norm_lanes: &norm_lanes,
        req,
        m_total,
        sep_cross,
        max_c_states,
        lb_vias,
        lb_barrels,
        best_plan: &mut best_plan,
        last_via_err: &mut last_via_err,
        stats: &mut stats,
        crossing_budget_hit: &mut crossing_budget_hit,
        layer_budget_hit: &mut layer_budget_hit,
        valid_orders_found: &mut valid_orders_found,
    };
    dfs_words(&mut ws, &mut init_order, &init_min_u, &mut word, &mut word_wins);

    if let Some(mut plan) = best_plan {
        let hit_lb = plan.objective.physical_barrels <= lb_barrels
            && plan.objective.layer_changes <= lb_vias
            && plan.objective.over_two_via_charge == 0;
        plan.optimality_proved = hit_lb || (!crossing_budget_hit && !layer_budget_hit);
        plan.stats = stats;
        return Ok(plan);
    }

    if valid_orders_found == 0 {
        if crossing_budget_hit {
            return Err(BusPlanError::BudgetExceeded {
                phase: "crossing_order",
                states: stats.crossing_states,
            });
        }
        return Err(BusPlanError::NoCrossingOrder);
    }
    if let Some(via_err) = last_via_err {
        return Err(via_err);
    }
    if layer_budget_hit {
        return Err(BusPlanError::BudgetExceeded {
            phase: "layer_assignment",
            states: stats.layer_states,
        });
    }
    if crossing_budget_hit {
        return Err(BusPlanError::BudgetExceeded {
            phase: "crossing_order",
            states: stats.crossing_states,
        });
    }
    if req.available_layers.len() >= 4 {
        Err(BusPlanError::NoFourLayerPlan)
    } else {
        Err(BusPlanError::NoLayerAssignment)
    }
}
