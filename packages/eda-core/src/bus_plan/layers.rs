use super::diagnose::InversionPair;
use super::geometry::{interval_has_legal_via_u, slot_offsets_for_order, NormalizedLane};
use super::schedule::schedule_crossings_and_vias;
use super::types::{BusLayerPlan, BusPlanError, BusPlanRequest, PlanObjective, SearchStats};

#[inline]
fn plan_score_key(obj: &PlanObjective) -> (usize, usize, usize) {
    let weighted = obj.physical_barrels + 5 * obj.over_two_via_charge + obj.soft_cut_charge;
    (weighted, obj.physical_barrels, obj.layer_changes)
}

/// Weighted LIS on a subset of lanes eligible for 0-change planar backbone on a given layer.
fn max_weight_increasing_subseq(items: &[(usize, usize)]) -> usize {
    // items: (end_rank, weight) in increasing start_rank order
    let n = items.len();
    if n == 0 {
        return 0;
    }
    let mut dp = vec![0usize; n];
    let mut best = 0usize;
    for i in 0..n {
        let mut cur = items[i].1;
        for j in 0..i {
            if items[j].0 < items[i].0 {
                cur = cur.max(dp[j] + items[i].1);
            }
        }
        dp[i] = cur;
        best = best.max(cur);
    }
    best
}

/// Compute mathematically sound lower bounds `(lb_logical_changes, lb_physical_barrels)` valid for any layer count.
pub(super) fn compute_exact_lower_bounds(lanes: &[NormalizedLane], num_layers: usize) -> (usize, usize) {
    let mut base_changes = 0usize;
    let mut base_barrels = 0usize;
    let mut eligible_by_layer: Vec<Vec<(usize, usize)>> = vec![Vec::new(); num_layers];
    let mut eligible_barrels_by_layer: Vec<Vec<(usize, usize)>> = vec![Vec::new(); num_layers];

    for nl in lanes {
        let bmult = if nl.base.is_diff_pair { 2 } else { 1 };
        if nl.start_lidx != nl.end_lidx {
            base_changes += 1;
            base_barrels += bmult;
        } else if nl.needs_pol_swap {
            base_changes += 2;
            base_barrels += 2 * bmult;
        } else {
            // Either stays on start_lidx (0 changes) or dives and returns (>= 2 changes)
            eligible_by_layer[nl.start_lidx].push((nl.base.end_rank, 2));
            eligible_barrels_by_layer[nl.start_lidx].push((nl.base.end_rank, 2 * bmult));
        }
    }

    for lidx in 0..num_layers {
        let tot_c: usize = eligible_by_layer[lidx].iter().map(|x| x.1).sum();
        let saved_c = max_weight_increasing_subseq(&eligible_by_layer[lidx]);
        base_changes += tot_c - saved_c;

        let tot_b: usize = eligible_barrels_by_layer[lidx].iter().map(|x| x.1).sum();
        let saved_b = max_weight_increasing_subseq(&eligible_barrels_by_layer[lidx]);
        base_barrels += tot_b - saved_b;
    }
    (base_changes, base_barrels)
}

/// Stage C/D unified exact branch-and-bound layer assignment for a fixed reduced word.
/// Uses rigid-block contraction (via_keepout & narrow-window hard propagation),
/// XOR 2-coloring / greedy clique lower-bound pruning, unit propagation, and Stage E verification.
#[allow(clippy::too_many_arguments)]
pub(super) fn solve_layers_for_reduced_word(
    word: &[InversionPair],
    win_bounds: &[(i64, i64)],
    lanes: &[NormalizedLane],
    req: &BusPlanRequest,
    lower_bound_vias: usize,
    lower_bound_barrels: usize,
    best_plan: &mut Option<BusLayerPlan>,
    last_via_err: &mut Option<BusPlanError>,
    stats: &mut SearchStats,
    layer_budget_hit: &mut bool,
) {
    let k = lanes.len();
    let m = word.len();
    let num_layers = req.available_layers.len();
    let max_chg = req.transition.max_changes_per_lane;
    let h_base = req.frame.same_lane_via_gap_nm / 2;
    let u_via_min = req.frame.u_min_nm + req.frame.source_escape_band_nm;
    let u_via_max = req.frame.u_max_nm - req.frame.destination_end_margin_nm;

    // 1. Track per-lane crossing sequences and exact lateral ranks/offsets in every gap
    let mut cur_order: Vec<usize> = (0..k).collect();
    let mut lane_events: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut gap_ranks: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut gap_offsets: Vec<Vec<i64>> = vec![Vec::new(); k];

    let init_offs = slot_offsets_for_order(&cur_order, lanes, &req.frame);
    for (rank, &l) in cur_order.iter().enumerate() {
        gap_ranks[l].push(rank);
        gap_offsets[l].push(init_offs[l]);
    }
    for (t, &pair) in word.iter().enumerate() {
        lane_events[pair.i].push(t);
        lane_events[pair.j].push(t);
        let pos = cur_order
            .windows(2)
            .position(|w| (w[0] == pair.i && w[1] == pair.j) || (w[0] == pair.j && w[1] == pair.i));
        if let Some(p) = pos {
            cur_order.swap(p, p + 1);
        }
        let offs = slot_offsets_for_order(&cur_order, lanes, &req.frame);
        for &l in &[pair.i, pair.j] {
            let r = cur_order.iter().position(|&x| x == l).unwrap_or(0);
            gap_ranks[l].push(r);
            gap_offsets[l].push(offs[l]);
        }
    }

    // Handle 0-crossing buses directly via Stage E
    if m == 0 {
        let empty_cols = vec![Vec::new(); k];
        match schedule_crossings_and_vias(
            word,
            win_bounds,
            &gap_ranks,
            &gap_offsets,
            &lane_events,
            &empty_cols,
            lanes,
            req,
            lower_bound_vias,
            stats,
        ) {
            Ok(plan) => {
                let take = best_plan
                    .as_ref()
                    .map_or(true, |b| plan_score_key(&plan.objective) < plan_score_key(&b.objective));
                if take {
                    *best_plan = Some(plan);
                }
            }
            Err(e @ BusPlanError::NoViaRoom { .. }) => *last_via_err = Some(e),
            Err(_) => {}
        }
        return;
    }

    // 2. Contract rigid blocks: consecutive crossings on the same lane with NO legal via slot
    // between them MUST share the exact same copper layer (zero-branch hard propagation).
    let mut lane_blocks: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut event_to_block: Vec<Vec<usize>> = vec![Vec::new(); k];
    let mut block_lane: Vec<usize> = Vec::new();
    let mut block_init_domain: Vec<u64> = Vec::new();

    for l in 0..k {
        let evs = &lane_events[l];
        if evs.is_empty() {
            continue;
        }
        let nl = &lanes[l];
        let mut cur_blk = block_lane.len();
        block_lane.push(l);
        block_init_domain.push(nl.allowed_mask);
        lane_blocks[l].push(cur_blk);
        event_to_block[l].push(cur_blk);

        // Pin first block if no legal via before first crossing
        let first_cross = word[evs[0]];
        let extra0 = if lanes[first_cross.i].base.is_diff_pair || lanes[first_cross.j].base.is_diff_pair {
            req.frame.pair_pitch_nm
        } else {
            0
        };
        let pre_hi = win_bounds[evs[0]].1.saturating_sub(h_base + extra0).min(u_via_max);
        if pre_hi < u_via_min {
            if last_via_err.is_none() {
                *last_via_err = Some(BusPlanError::NoViaRoom { lane: l, ordinal: 0 });
            }
            block_init_domain[cur_blk] &= 1u64 << nl.start_lidx;
        } else if !interval_has_legal_via_u(u_via_min, pre_hi, gap_offsets[l][0], nl.base.is_diff_pair, req) {
            block_init_domain[cur_blk] &= 1u64 << nl.start_lidx;
        }

        for ei in 1..evs.len() {
            let prev_t = evs[ei - 1];
            let next_t = evs[ei];
            let p_prev = word[prev_t];
            let p_next = word[next_t];
            let e_prev = if lanes[p_prev.i].base.is_diff_pair || lanes[p_prev.j].base.is_diff_pair {
                req.frame.pair_pitch_nm
            } else {
                0
            };
            let e_next = if lanes[p_next.i].base.is_diff_pair || lanes[p_next.j].base.is_diff_pair {
                req.frame.pair_pitch_nm
            } else {
                0
            };
            let gap_lo = win_bounds[prev_t].0.saturating_add(h_base + e_prev).max(u_via_min);
            let gap_hi = win_bounds[next_t].1.saturating_sub(h_base + e_next).min(u_via_max);
            let can_switch = interval_has_legal_via_u(
                gap_lo,
                gap_hi,
                gap_offsets[l][ei],
                nl.base.is_diff_pair,
                req,
            );
            if can_switch {
                cur_blk = block_lane.len();
                block_lane.push(l);
                block_init_domain.push(nl.allowed_mask);
                lane_blocks[l].push(cur_blk);
            }
            event_to_block[l].push(cur_blk);
        }

        // Pin last block if no legal via after last crossing
        let last_t = *evs.last().unwrap();
        let last_cross = word[last_t];
        let extra_last = if lanes[last_cross.i].base.is_diff_pair || lanes[last_cross.j].base.is_diff_pair {
            req.frame.pair_pitch_nm
        } else {
            0
        };
        let post_lo = win_bounds[last_t].0.saturating_add(h_base + extra_last).max(u_via_min);
        if post_lo > u_via_max {
            if last_via_err.is_none() {
                *last_via_err = Some(BusPlanError::NoViaRoom { lane: l, ordinal: 1 });
            }
            block_init_domain[cur_blk] &= 1u64 << nl.end_lidx;
        } else if !interval_has_legal_via_u(post_lo, u_via_max, gap_offsets[l][evs.len()], nl.base.is_diff_pair, req) {
            block_init_domain[cur_blk] &= 1u64 << nl.end_lidx;
        }
    }

    let nb = block_lane.len();
    if block_init_domain.iter().any(|&d| d == 0) {
        return;
    }

    // 3. Build crossing inequality graph on rigid blocks
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); nb];
    let mut ev_cursor = vec![0usize; k];
    for &pair in word {
        let bi = event_to_block[pair.i][ev_cursor[pair.i]];
        let bj = event_to_block[pair.j][ev_cursor[pair.j]];
        ev_cursor[pair.i] += 1;
        ev_cursor[pair.j] += 1;
        if bi == bj {
            return;
        }
        if !adj[bi].contains(&bj) {
            adj[bi].push(bj);
            adj[bj].push(bi);
        }
    }

    // 4. Instant structural infeasibility checks (2L bipartiteness / multi-layer clique bound)
    if num_layers == 2 {
        let mut parity: Vec<i8> = vec![-1; nb];
        let mut q = std::collections::VecDeque::new();
        for start in 0..nb {
            if parity[start] != -1 {
                continue;
            }
            parity[start] = 0;
            q.push_back(start);
            while let Some(u) = q.pop_front() {
                for &v in &adj[u] {
                    if parity[v] == -1 {
                        parity[v] = 1 - parity[u];
                        q.push_back(v);
                    } else if parity[v] == parity[u] {
                        return; // Odd frustration cycle on 2 layers -> provably infeasible!
                    }
                }
            }
        }
    } else {
        // Greedy clique check from every vertex (catches K_4 on 3L immediately)
        for start in 0..nb {
            let mut clique = vec![start];
            let mut cands = adj[start].clone();
            cands.sort_by(|&a, &b| adj[b].len().cmp(&adj[a].len()).then_with(|| a.cmp(&b)));
            for v in cands {
                if clique.iter().all(|&u| adj[u].contains(&v)) {
                    clique.push(v);
                    if clique.len() > num_layers {
                        return; // Clique size exceeds available layers -> provably infeasible!
                    }
                }
            }
        }
    }

    // 5. Branch-and-bound with MRV + unit propagation + per-lane parity/budget/objective pruning
    struct BbCtx<'a> {
        word: &'a [InversionPair],
        win_bounds: &'a [(i64, i64)],
        gap_ranks: &'a [Vec<usize>],
        gap_offsets: &'a [Vec<i64>],
        lane_events: &'a [Vec<usize>],
        lane_blocks: &'a [Vec<usize>],
        event_to_block: &'a [Vec<usize>],
        block_lane: &'a [usize],
        adj: &'a [Vec<usize>],
        lanes: &'a [NormalizedLane],
        req: &'a BusPlanRequest,
        max_chg: usize,
        lower_bound_vias: usize,
        lower_bound_barrels: usize,
        best_plan: &'a mut Option<BusLayerPlan>,
        last_via_err: &'a mut Option<BusPlanError>,
        stats: &'a mut SearchStats,
        budget_hit: &'a mut bool,
    }

    fn lower_bound_check(ctx: &BbCtx<'_>, assigned: &[Option<usize>]) -> Option<(usize, usize, usize)> {
        let mut lb_changes = 0usize;
        let mut lb_barrels = 0usize;
        let mut lb_over2 = 0usize;
        let mut free_zero_by_layer: Vec<Vec<(usize, usize)>> = vec![Vec::new(); ctx.req.available_layers.len()];

        for (l, nl) in ctx.lanes.iter().enumerate() {
            let bmult = if nl.base.is_diff_pair { 2 } else { 1 };
            let blks = &ctx.lane_blocks[l];
            if blks.is_empty() {
                let c = if nl.start_lidx != nl.end_lidx {
                    1
                } else if nl.needs_pol_swap {
                    2
                } else {
                    0
                };
                if c > ctx.max_chg {
                    return None;
                }
                lb_changes += c;
                lb_barrels += c * bmult;
                if c > 2 {
                    lb_over2 += c - 2;
                }
                continue;
            }
            let mut min_c = 0usize;
            let mut prev_known = nl.start_lidx;
            let mut all_assigned = true;
            for &b in blks {
                if let Some(c) = assigned[b] {
                    if c != prev_known {
                        min_c += 1;
                    }
                    prev_known = c;
                } else {
                    all_assigned = false;
                }
            }
            if prev_known != nl.end_lidx {
                min_c += 1;
            }
            if nl.needs_pol_swap {
                let pol_floor = if nl.start_lidx == nl.end_lidx { 2 } else { 1 };
                min_c = min_c.max(pol_floor);
            }
            if min_c > ctx.max_chg {
                return None;
            }
            if min_c == 0 && !all_assigned && nl.start_lidx == nl.end_lidx && !nl.needs_pol_swap {
                free_zero_by_layer[nl.start_lidx].push((nl.base.end_rank, 2 * bmult));
            }
            lb_changes += min_c;
            lb_barrels += min_c * bmult;
            if min_c > 2 {
                lb_over2 += min_c - 2;
            }
        }

        // Lemma 1 clique/LIS tail bound for unassigned zero-change lanes on the same layer
        for items in &free_zero_by_layer {
            if items.len() > 1 {
                let tot: usize = items.iter().map(|x| x.1).sum();
                let saved = max_weight_increasing_subseq(items);
                lb_barrels += tot - saved;
            }
        }
        let lb_weighted = lb_barrels + 5 * lb_over2;
        Some((lb_weighted, lb_barrels, lb_changes))
    }

    fn propagate(
        ctx: &BbCtx<'_>,
        domains: &mut [u64],
        assigned: &mut [Option<usize>],
        mut queue: Vec<(usize, usize)>,
    ) -> bool {
        while let Some((u, c)) = queue.pop() {
            if let Some(prev) = assigned[u] {
                if prev != c {
                    return false;
                }
                continue;
            }
            if (domains[u] & (1u64 << c)) == 0 {
                return false;
            }
            assigned[u] = Some(c);
            domains[u] = 1u64 << c;
            for &v in &ctx.adj[u] {
                let new_dom = domains[v] & !(1u64 << c);
                if new_dom == 0 {
                    return false;
                }
                if new_dom != domains[v] {
                    domains[v] = new_dom;
                    if assigned[v].is_none() && new_dom.count_ones() == 1 {
                        let forced = new_dom.trailing_zeros() as usize;
                        queue.push((v, forced));
                    }
                }
            }
        }
        true
    }

    fn dfs(ctx: &mut BbCtx<'_>, domains: &[u64], assigned: &[Option<usize>]) {
        if *ctx.budget_hit {
            return;
        }
        // Early stop if incumbent already hits mathematical lower bound
        if let Some(ref bp) = ctx.best_plan {
            if bp.objective.physical_barrels <= ctx.lower_bound_barrels
                && bp.objective.layer_changes <= ctx.lower_bound_vias
                && bp.objective.over_two_via_charge == 0
            {
                return;
            }
        }
        ctx.stats.layer_states += 1;
        if ctx.stats.layer_states > ctx.req.max_layer_states {
            *ctx.budget_hit = true;
            return;
        }

        let Some((lb_w, lb_b, lb_c)) = lower_bound_check(ctx, assigned) else {
            ctx.stats.backtracks += 1;
            return;
        };
        if let Some(ref bp) = ctx.best_plan {
            if (lb_w, lb_b, lb_c) >= plan_score_key(&bp.objective) {
                ctx.stats.backtracks += 1;
                return;
            }
        }

        // MRV / DSATUR variable selection: smallest domain, tie-break highest conflict degree
        let mut pick: Option<usize> = None;
        let mut pick_key = (u32::MAX, 0usize, usize::MAX);
        for b in 0..domains.len() {
            if assigned[b].is_some() {
                continue;
            }
            let dsize = domains[b].count_ones();
            let deg = ctx.adj[b].len();
            let key = (dsize, usize::MAX - deg, b);
            if key < pick_key {
                pick_key = key;
                pick = Some(b);
            }
        }

        let Some(u) = pick else {
            // Complete valid coloring! Run Stage E to check via geometry & spacing
            let k = ctx.lanes.len();
            let mut ev_cols = vec![Vec::new(); k];
            for l in 0..k {
                ev_cols[l] = ctx.event_to_block[l]
                    .iter()
                    .map(|&b| assigned[b].unwrap())
                    .collect();
            }
            match schedule_crossings_and_vias(
                ctx.word,
                ctx.win_bounds,
                ctx.gap_ranks,
                ctx.gap_offsets,
                ctx.lane_events,
                &ev_cols,
                ctx.lanes,
                ctx.req,
                ctx.lower_bound_vias,
                ctx.stats,
            ) {
                Ok(plan) => {
                    let take = ctx.best_plan.as_ref().map_or(true, |b| {
                        plan_score_key(&plan.objective) < plan_score_key(&b.objective)
                    });
                    if take {
                        *ctx.best_plan = Some(plan);
                    }
                }
                Err(e @ BusPlanError::NoViaRoom { .. }) => *ctx.last_via_err = Some(e),
                Err(_) => {}
            }
            return;
        };

        // Order candidate colors for block `u`: prefer staying on lane's start_lidx (or previous block's layer) first!
        let l = ctx.block_lane[u];
        let pref_layer = ctx.lanes[l].start_lidx;
        let mut dom = domains[u];
        let mut cands = Vec::with_capacity(dom.count_ones() as usize);
        while dom != 0 {
            let c = dom.trailing_zeros() as usize;
            cands.push(c);
            dom &= dom - 1;
        }
        cands.sort_by_key(|&c| {
            let same_start = usize::from(c != pref_layer);
            let same_end = usize::from(c != ctx.lanes[l].end_lidx);
            (same_start, same_end, c)
        });

        for c in cands {
            let mut next_dom = domains.to_vec();
            let mut next_asg = assigned.to_vec();
            if propagate(ctx, &mut next_dom, &mut next_asg, vec![(u, c)]) {
                dfs(ctx, &next_dom, &next_asg);
            } else {
                ctx.stats.backtracks += 1;
            }
            if *ctx.budget_hit {
                return;
            }
        }
    }

    // Seed unit propagation with any already-singleton pinned domains
    let mut init_dom = block_init_domain;
    let mut init_asg = vec![None; nb];
    let init_q: Vec<(usize, usize)> = (0..nb)
        .filter(|&b| init_dom[b].count_ones() == 1)
        .map(|b| (b, init_dom[b].trailing_zeros() as usize))
        .collect();

    let mut ctx = BbCtx {
        word,
        win_bounds,
        gap_ranks: &gap_ranks,
        gap_offsets: &gap_offsets,
        lane_events: &lane_events,
        lane_blocks: &lane_blocks,
        event_to_block: &event_to_block,
        block_lane: &block_lane,
        adj: &adj,
        lanes,
        req,
        max_chg,
        lower_bound_vias,
        lower_bound_barrels,
        best_plan,
        last_via_err,
        stats,
        budget_hit: layer_budget_hit,
    };

    if propagate(&ctx, &mut init_dom, &mut init_asg, init_q) {
        dfs(&mut ctx, &init_dom, &init_asg);
    }
}
