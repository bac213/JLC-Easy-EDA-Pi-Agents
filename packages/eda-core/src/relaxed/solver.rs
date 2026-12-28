use super::eval::evaluate;
use super::geom::{
    build_chain_meta, build_pair_indices, clear_box, contains_box, effective_reach_ok,
    inner_edge, is_hard_legal, move_box, move_point, next_row_edge, normal_span, place_on_row,
    row0_edge, tan_center, within_reach, Rng,
};
use super::polish::{straighten_short_chains, tidy_rows};
use super::seed::seed_structured_rows;
use super::types::{PlacedState, RelaxedMove, RelaxedRequest, RelaxedResult, Side};

/// Run the full 3-stage neat & routability-first peripheral placement engine.
pub fn solve_relaxed(req: &RelaxedRequest) -> Result<RelaxedResult, String> {
    if req.grid_nm <= 0 || req.gap_nm < 0 || req.max_reach_nm <= 0 {
        return Err("invalid relaxed solver parameters".to_string());
    }
    if req.parts.is_empty() {
        return Ok(RelaxedResult {
            moves: Vec::new(),
            crossings: 0,
            blocked_exits: 0,
            crowded_pairs: 0,
            total_wire_nm: 0,
        });
    }

    let (pairs, partner) = build_pair_indices(req);
    let (chains, member_chain) = build_chain_meta(req);
    let mut current = seed_structured_rows(req, &partner, &chains, &member_chain);
    let (mut cur_cost, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
    let mut best = current.clone();
    let mut best_cost = cur_cost;

    let n = req.parts.len();
    let grid = req.grid_nm;
    let row0_gap = req.corridor_buffer_nm.max(req.gap_nm);
    let comfort = req.comfort_gap_nm.max(req.gap_nm);
    let total_iters = req.iterations.clamp(200, 5_000);
    let mut rng = Rng::new(0x9E37_79B9_7F4A_7C15u64 ^ (n as u64 * 2654435761));

    let t_start = 1_400.0f64;
    let t_end = 10.0f64;

    // Stage 2: Row-preserving & cluster-safe structured optimization (NO 2D wobble, NO sideways rotation!)
    for iter in 0..total_iters {
        let progress = (iter as f64) / (total_iters as f64);
        let temp = t_start * (t_end / t_start).powf(progress);

        let roll = rng.next_usize(100);
        let i = rng.next_usize(n);
        if !current[i].placed {
            continue;
        }
        let mc_i = member_chain[i];

        if roll < 50 {
            // Move 1: 1D tangential slide strictly along the part's row baseline (inner edge stays razor-sharp!)
            let max_steps = ((1.0 - progress * 0.7) * 16.0).max(2.0) as i64;
            let s = (rng.next_usize((max_steps * 2 + 1) as usize) as i64) - max_steps;
            if s == 0 {
                continue;
            }
            let part = &req.parts[i];
            let old = current[i];
            let (ndx, ndy) = match old.side {
                Side::Left | Side::Right => (old.dx_nm, old.dy_nm + s * grid),
                Side::Bottom | Side::Top => (old.dx_nm + s * grid, old.dy_nm),
            };
            let nb = move_box(part.bounds, part.cx_nm, part.cy_nm, ndx, ndy, old.turn);
            let npin = move_point(part.pin, part.cx_nm, part.cy_nm, ndx, ndy, old.turn);
            if !effective_reach_ok(i, npin, &current, &member_chain, req)
                || !is_hard_legal(nb, Some(i), None, &current, req)
            {
                continue;
            }
            current[i] = PlacedState {
                dx_nm: ndx,
                dy_nm: ndy,
                turn: old.turn,
                bounds: nb,
                pin: npin,
                other_pin: part.other_pin.map(|op| move_point(op, part.cx_nm, part.cy_nm, ndx, ndy, old.turn)),
                side: old.side,
                ring: old.ring,
                canonical_turn: old.canonical_turn,
                placed: true,
            };
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                }
            } else {
                current[i] = old;
            }
        } else if roll < 70 && n >= 2 {
            // Move 2: Same-side slot swap (never break an inline 3+ wing or invert a chain head & tail!)
            let j = rng.next_usize(n);
            if i == j || !current[j].placed || current[i].side != current[j].side {
                continue;
            }
            if mc_i.map_or(false, |m| m.len >= 3) || member_chain[j].map_or(false, |m| m.len >= 3) {
                continue;
            }
            if let (Some(ma), Some(mb)) = (mc_i, member_chain[j]) {
                if ma.chain_idx == mb.chain_idx {
                    continue;
                }
            }
            let old_i = current[i];
            let old_j = current[j];
            let side = old_i.side;
            let pi = &req.parts[i];
            let pj = &req.parts[j];

            let edge_i = inner_edge(old_j.bounds, side);
            let edge_j = inner_edge(old_i.bounds, side);
            let tan_i = tan_center(old_j.bounds, side);
            let tan_j = tan_center(old_i.bounds, side);

            let (ndx_i, ndy_i, nb_i, npin_i) = place_on_row(pi, old_i.turn, side, edge_i, tan_i, grid);
            let (ndx_j, ndy_j, nb_j, npin_j) = place_on_row(pj, old_j.turn, side, edge_j, tan_j, grid);

            if !effective_reach_ok(i, npin_i, &current, &member_chain, req)
                || !effective_reach_ok(j, npin_j, &current, &member_chain, req)
                || !clear_box(nb_i, nb_j, req.gap_nm)
                || !is_hard_legal(nb_i, Some(i), Some(j), &current, req)
                || !is_hard_legal(nb_j, Some(i), Some(j), &current, req)
            {
                continue;
            }

            current[i] = PlacedState {
                dx_nm: ndx_i,
                dy_nm: ndy_i,
                turn: old_i.turn,
                bounds: nb_i,
                pin: npin_i,
                other_pin: pi.other_pin.map(|op| move_point(op, pi.cx_nm, pi.cy_nm, ndx_i, ndy_i, old_i.turn)),
                side,
                ring: old_j.ring,
                canonical_turn: old_i.canonical_turn,
                placed: true,
            };
            current[j] = PlacedState {
                dx_nm: ndx_j,
                dy_nm: ndy_j,
                turn: old_j.turn,
                bounds: nb_j,
                pin: npin_j,
                other_pin: pj.other_pin.map(|op| move_point(op, pj.cx_nm, pj.cy_nm, ndx_j, ndy_j, old_j.turn)),
                side,
                ring: old_i.ring,
                canonical_turn: old_j.canonical_turn,
                placed: true,
            };
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                }
            } else {
                current[i] = old_i;
                current[j] = old_j;
            }
        } else if roll < 84 {
            // Move 3: Clean Ring Switch (Ring 0 <-> Ring 1 on the exact flush baseline!)
            // Protect 3+ inline wing members and never push an HF chain head (`pos == 0`) to Ring 1!
            if mc_i.map_or(false, |m| m.len >= 3 || (m.pos == 0 && current[i].ring == 0)) {
                continue;
            }
            let old = current[i];
            let side = old.side;
            let new_ring: u8 = if old.ring == 0 { 1 } else { 0 };
            let new_edge = if new_ring == 0 {
                row0_edge(req.anchor, side, row0_gap)
            } else {
                next_row_edge(&current, req.anchor, side, 1, row0_gap, comfort)
            };

            // If part belongs to a symmetric pair, move BOTH pair legs together!
            if let Some(mate) = partner[i] {
                if !current[mate].placed || current[mate].side != side {
                    continue;
                }
                let old_m = current[mate];
                let pi = &req.parts[i];
                let pm = &req.parts[mate];
                let (dxi, dyi, nbi, npini) =
                    place_on_row(pi, old.turn, side, new_edge, tan_center(old.bounds, side), grid);
                let (dxm, dym, nbm, npinm) =
                    place_on_row(pm, old_m.turn, side, new_edge, tan_center(old_m.bounds, side), grid);
                if !effective_reach_ok(i, npini, &current, &member_chain, req)
                    || !effective_reach_ok(mate, npinm, &current, &member_chain, req)
                    || !clear_box(nbi, nbm, req.gap_nm)
                    || !is_hard_legal(nbi, Some(i), Some(mate), &current, req)
                    || !is_hard_legal(nbm, Some(i), Some(mate), &current, req)
                {
                    continue;
                }
                current[i] = PlacedState {
                    dx_nm: dxi,
                    dy_nm: dyi,
                    turn: old.turn,
                    bounds: nbi,
                    pin: npini,
                    other_pin: pi.other_pin.map(|op| move_point(op, pi.cx_nm, pi.cy_nm, dxi, dyi, old.turn)),
                    side,
                    ring: new_ring,
                    canonical_turn: old.canonical_turn,
                    placed: true,
                };
                current[mate] = PlacedState {
                    dx_nm: dxm,
                    dy_nm: dym,
                    turn: old_m.turn,
                    bounds: nbm,
                    pin: npinm,
                    other_pin: pm.other_pin.map(|op| move_point(op, pm.cx_nm, pm.cy_nm, dxm, dym, old_m.turn)),
                    side,
                    ring: new_ring,
                    canonical_turn: old_m.canonical_turn,
                    placed: true,
                };
                let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
                let delta = nc - cur_cost;
                if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                    cur_cost = nc;
                    if nc < best_cost {
                        best_cost = nc;
                        best = current.clone();
                    }
                } else {
                    current[i] = old;
                    current[mate] = old_m;
                }
            } else {
                let pi = &req.parts[i];
                let (dxi, dyi, nbi, npini) =
                    place_on_row(pi, old.turn, side, new_edge, tan_center(old.bounds, side), grid);
                if !effective_reach_ok(i, npini, &current, &member_chain, req)
                    || !is_hard_legal(nbi, Some(i), None, &current, req)
                {
                    continue;
                }
                current[i] = PlacedState {
                    dx_nm: dxi,
                    dy_nm: dyi,
                    turn: old.turn,
                    bounds: nbi,
                    pin: npini,
                    other_pin: pi.other_pin.map(|op| move_point(op, pi.cx_nm, pi.cy_nm, dxi, dyi, old.turn)),
                    side,
                    ring: new_ring,
                    canonical_turn: old.canonical_turn,
                    placed: true,
                };
                let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
                let delta = nc - cur_cost;
                if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                    cur_cost = nc;
                    if nc < best_cost {
                        best_cost = nc;
                        best = current.clone();
                    }
                } else {
                    current[i] = old;
                }
            }
        } else if roll < 92 && !chains.is_empty() {
            // Move 4: Rigid whole-chain tangential slide (slides an entire inline RC wing together without breaking bus alignment!)
            let ch = &chains[rng.next_usize(chains.len())];
            if !ch.members.iter().all(|&m| current[m].placed && current[m].side == ch.side) {
                continue;
            }
            let max_steps = ((1.0 - progress * 0.7) * 10.0).max(2.0) as i64;
            let s = (rng.next_usize((max_steps * 2 + 1) as usize) as i64) - max_steps;
            if s == 0 {
                continue;
            }
            let side = ch.side;
            let mut old_states = Vec::with_capacity(ch.members.len());
            let mut new_states = Vec::with_capacity(ch.members.len());
            let mut ok = true;
            for &m in &ch.members {
                let old = current[m];
                let p = &req.parts[m];
                let (ndx, ndy) = match side {
                    Side::Left | Side::Right => (old.dx_nm, old.dy_nm + s * grid),
                    Side::Bottom | Side::Top => (old.dx_nm + s * grid, old.dy_nm),
                };
                let nb = move_box(p.bounds, p.cx_nm, p.cy_nm, ndx, ndy, old.turn);
                let npin = move_point(p.pin, p.cx_nm, p.cy_nm, ndx, ndy, old.turn);
                if !contains_box(req.usable, nb) || !clear_box(req.anchor, nb, req.gap_nm) {
                    ok = false;
                    break;
                }
                if req.obstacles.iter().any(|&o| !clear_box(o, nb, req.gap_nm)) {
                    ok = false;
                    break;
                }
                for (other_idx, st) in current.iter().enumerate() {
                    if !st.placed || ch.members.contains(&other_idx) {
                        continue;
                    }
                    if !clear_box(st.bounds, nb, req.gap_nm) {
                        ok = false;
                        break;
                    }
                }
                if !ok {
                    break;
                }
                old_states.push((m, old));
                new_states.push((
                    m,
                    PlacedState {
                        dx_nm: ndx,
                        dy_nm: ndy,
                        turn: old.turn,
                        bounds: nb,
                        pin: npin,
                        other_pin: p.other_pin.map(|op| move_point(op, p.cx_nm, p.cy_nm, ndx, ndy, old.turn)),
                        side,
                        ring: old.ring,
                        canonical_turn: old.canonical_turn,
                        placed: true,
                    },
                ));
            }
            if !ok || new_states.is_empty() {
                continue;
            }
            // Check first member stays within normal IC pin reach
            if !within_reach(new_states[0].1.pin, req.parts[new_states[0].0].target, req.max_reach_nm) {
                continue;
            }
            for &(m, st) in &new_states {
                current[m] = st;
            }
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                }
            } else {
                for (m, old) in old_states {
                    current[m] = old;
                }
            }
        } else if !pairs.is_empty() {
            // Move 5: Rigid symmetric pair tangential slide (keeps both legs locked together!)
            let (a, b) = pairs[rng.next_usize(pairs.len())];
            if !current[a].placed || !current[b].placed || current[a].side != current[b].side {
                continue;
            }
            let max_steps = ((1.0 - progress * 0.7) * 14.0).max(2.0) as i64;
            let s = (rng.next_usize((max_steps * 2 + 1) as usize) as i64) - max_steps;
            if s == 0 {
                continue;
            }
            let old_a = current[a];
            let old_b = current[b];
            let side = old_a.side;
            let pa = &req.parts[a];
            let pb = &req.parts[b];
            let (dxa, dya) = match side {
                Side::Left | Side::Right => (old_a.dx_nm, old_a.dy_nm + s * grid),
                Side::Bottom | Side::Top => (old_a.dx_nm + s * grid, old_a.dy_nm),
            };
            let (dxb, dyb) = match side {
                Side::Left | Side::Right => (old_b.dx_nm, old_b.dy_nm + s * grid),
                Side::Bottom | Side::Top => (old_b.dx_nm + s * grid, old_b.dy_nm),
            };
            let nba = move_box(pa.bounds, pa.cx_nm, pa.cy_nm, dxa, dya, old_a.turn);
            let nbb = move_box(pb.bounds, pb.cx_nm, pb.cy_nm, dxb, dyb, old_b.turn);
            let npina = move_point(pa.pin, pa.cx_nm, pa.cy_nm, dxa, dya, old_a.turn);
            let npinb = move_point(pb.pin, pb.cx_nm, pb.cy_nm, dxb, dyb, old_b.turn);
            if !within_reach(npina, pa.target, req.max_reach_nm)
                || !within_reach(npinb, pb.target, req.max_reach_nm)
                || !clear_box(nba, nbb, req.gap_nm)
                || !is_hard_legal(nba, Some(a), Some(b), &current, req)
                || !is_hard_legal(nbb, Some(a), Some(b), &current, req)
            {
                continue;
            }
            current[a] = PlacedState {
                dx_nm: dxa,
                dy_nm: dya,
                turn: old_a.turn,
                bounds: nba,
                pin: npina,
                other_pin: pa.other_pin.map(|op| move_point(op, pa.cx_nm, pa.cy_nm, dxa, dya, old_a.turn)),
                side,
                ring: old_a.ring,
                canonical_turn: old_a.canonical_turn,
                placed: true,
            };
            current[b] = PlacedState {
                dx_nm: dxb,
                dy_nm: dyb,
                turn: old_b.turn,
                bounds: nbb,
                pin: npinb,
                other_pin: pb.other_pin.map(|op| move_point(op, pb.cx_nm, pb.cy_nm, dxb, dyb, old_b.turn)),
                side,
                ring: old_b.ring,
                canonical_turn: old_b.canonical_turn,
                placed: true,
            };
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                }
            } else {
                current[a] = old_a;
                current[b] = old_b;
            }
        } else {
            // Move 6: Snap a non-wing part's inner edge flush with a same-side same-ring neighbor
            if mc_i.map_or(false, |m| m.len >= 3) {
                continue;
            }
            let j = rng.next_usize(n);
            if i == j
                || !current[j].placed
                || current[i].side != current[j].side
                || current[i].ring != current[j].ring
                || member_chain[j].map_or(false, |m| m.len >= 3)
            {
                continue;
            }
            let old = current[i];
            let peer = current[j];
            let part = &req.parts[i];
            let peer_edge = inner_edge(peer.bounds, old.side);
            let (ndx, ndy, nb, npin) =
                place_on_row(part, old.turn, old.side, peer_edge, tan_center(old.bounds, old.side), grid);
            if (ndx == old.dx_nm && ndy == old.dy_nm)
                || !effective_reach_ok(i, npin, &current, &member_chain, req)
                || !is_hard_legal(nb, Some(i), None, &current, req)
            {
                continue;
            }
            current[i] = PlacedState {
                dx_nm: ndx,
                dy_nm: ndy,
                turn: old.turn,
                bounds: nb,
                pin: npin,
                other_pin: part.other_pin.map(|op| move_point(op, part.cx_nm, part.cy_nm, ndx, ndy, old.turn)),
                side: old.side,
                ring: old.ring,
                canonical_turn: old.canonical_turn,
                placed: true,
            };
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs, &chains, &member_chain);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                }
            } else {
                current[i] = old;
            }
        }
    }

    // Stage 3: Deterministic tidy-up polish (flush edges, pin alignment, uniform gaps)
    tidy_rows(&mut best, &mut best_cost, req, &pairs, &chains, &member_chain);
    straighten_short_chains(&mut best, req, &pairs, &chains, &member_chain);

    // Suppress unused helper warning if normal_span is kept for future multi-row depth checks
    let _ = normal_span;

    let (_, final_cross, final_exits, final_crowd, final_wire) =
        evaluate(&best, req, &pairs, &chains, &member_chain);

    let mut moves = Vec::with_capacity(n);
    for (i, st) in best.iter().enumerate() {
        if st.placed {
            moves.push(RelaxedMove {
                id: req.parts[i].id.clone(),
                dx_nm: st.dx_nm,
                dy_nm: st.dy_nm,
                turn: st.turn,
            });
        }
    }

    Ok(RelaxedResult {
        moves,
        crossings: final_cross,
        blocked_exits: final_exits,
        crowded_pairs: final_crowd,
        total_wire_nm: final_wire,
    })
}
