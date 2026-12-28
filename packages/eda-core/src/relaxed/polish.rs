use super::eval::evaluate;
use super::geom::{
    allowed_turns, blocks_own_hop, effective_reach_ok, inner_edge, is_hard_legal, move_box,
    move_point, outer_edge, place_on_row, preferred_facing_turn, preferred_wing_feed_turn,
    row0_edge, side_normal, snap_grid, tan_center, tan_coord, tan_span,
};
use super::seed::project_row_1d;
use super::types::{ChainInfo, MemberChainPos, PlacedState, RelaxedRequest, Side};

/// Stage 3: Deterministic Tidy Polish — flush inner edges, center-align straight pins, equalize gaps.
pub(super) fn tidy_rows(
    best: &mut Vec<PlacedState>,
    best_cost: &mut f64,
    req: &RelaxedRequest,
    pairs: &[(usize, usize)],
    chains: &[ChainInfo],
    member_chain: &[Option<MemberChainPos>],
) {
    let grid = req.grid_nm.max(1);
    let sides = [Side::Top, Side::Bottom, Side::Left, Side::Right];

    // Pass 1: Snap every non-wing part in a `(side, ring)` flush onto the row's canonical inner edge
    for &side in &sides {
        for ring in 0u8..3u8 {
            let row_indices: Vec<usize> = (0..best.len())
                .filter(|&i| {
                    best[i].placed
                        && best[i].side == side
                        && best[i].ring == ring
                        && !member_chain[i].map_or(false, |m| m.len >= 3)
                })
                .collect();
            if row_indices.len() < 2 {
                continue;
            }
            // Pick the outermost inner edge among parts in this row so snapping flush never crowds the anchor
            let target_edge = row_indices
                .iter()
                .map(|&i| inner_edge(best[i].bounds, side))
                .reduce(|acc, e| match side {
                    Side::Left | Side::Bottom => acc.min(e),
                    Side::Right | Side::Top => acc.max(e),
                })
                .unwrap();

            for &i in &row_indices {
                let cur_edge = inner_edge(best[i].bounds, side);
                if (cur_edge - target_edge).abs() <= grid {
                    continue;
                }
                let old = best[i];
                let part = &req.parts[i];
                let (dx, dy, nb, npin) =
                    place_on_row(part, old.turn, side, target_edge, tan_center(old.bounds, side), grid);
                if !effective_reach_ok(i, npin, best, member_chain, req)
                    || !is_hard_legal(nb, Some(i), None, best, req)
                {
                    continue;
                }
                best[i] = PlacedState {
                    dx_nm: dx,
                    dy_nm: dy,
                    turn: old.turn,
                    bounds: nb,
                    pin: npin,
                    other_pin: part.other_pin.map(|op| move_point(op, part.cx_nm, part.cy_nm, dx, dy, old.turn)),
                    side,
                    ring,
                    canonical_turn: old.canonical_turn,
                    placed: true,
                };
                let (nc, _, _, _, _) = evaluate(best, req, pairs, chains, member_chain);
                if nc <= *best_cost + 1.0 {
                    *best_cost = nc;
                } else {
                    best[i] = old;
                }
            }
        }
    }

    // Pass 2: Straight-pin snap — greedily align standalone / HF-cap parts directly opposite their target pad
    for i in 0..best.len() {
        if !best[i].placed || member_chain[i].map_or(false, |m| m.pos > 0) {
            continue;
        }
        let old = best[i];
        let part = &req.parts[i];
        let err = tan_coord(part.target, old.side) - tan_coord(old.pin, old.side);
        if err.abs() < grid || err.abs() > 1_200_000 {
            continue;
        }
        let step_tan = snap_grid(err, grid);
        if step_tan == 0 {
            continue;
        }
        let (ndx, ndy) = match old.side {
            Side::Left | Side::Right => (old.dx_nm, old.dy_nm + step_tan),
            Side::Bottom | Side::Top => (old.dx_nm + step_tan, old.dy_nm),
        };
        let nb = move_box(part.bounds, part.cx_nm, part.cy_nm, ndx, ndy, old.turn);
        let npin = move_point(part.pin, part.cx_nm, part.cy_nm, ndx, ndy, old.turn);
        if !effective_reach_ok(i, npin, best, member_chain, req)
            || !is_hard_legal(nb, Some(i), None, best, req)
        {
            continue;
        }
        best[i] = PlacedState {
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
        let (nc, _, _, _, _) = evaluate(best, req, pairs, chains, member_chain);
        if nc < *best_cost {
            *best_cost = nc;
        } else {
            best[i] = old;
        }
    }

    // Pass 3: Equalize gaps inside each row so spacing looks ruler-measured
    for &side in &sides {
        for ring in 0u8..2u8 {
            let mut row_indices: Vec<usize> = (0..best.len())
                .filter(|&i| best[i].placed && best[i].side == side && best[i].ring == ring)
                .collect();
            if row_indices.len() < 3 {
                continue;
            }
            row_indices.sort_by_key(|&i| tan_center(best[i].bounds, side));
            for k in 1..(row_indices.len() - 1) {
                let left_i = row_indices[k - 1];
                let mid_i = row_indices[k];
                let right_i = row_indices[k + 1];
                let (lo_bound, hi_bound) = match side {
                    Side::Left | Side::Right => (best[left_i].bounds.max_y_nm, best[right_i].bounds.min_y_nm),
                    Side::Bottom | Side::Top => (best[left_i].bounds.max_x_nm, best[right_i].bounds.min_x_nm),
                };
                let span_mid = tan_span(best[mid_i].bounds, side);
                let free_space = hi_bound - lo_bound - span_mid;
                // Only equalize when parts belong to the same local cluster (not separated by a huge gap)
                if free_space < req.gap_nm * 2 || free_space > req.comfort_gap_nm * 3 {
                    continue;
                }
                let target_center = (lo_bound + hi_bound) / 2;
                let cur_center = tan_center(best[mid_i].bounds, side);
                let shift = snap_grid(target_center - cur_center, grid);
                if shift == 0 {
                    continue;
                }
                let old = best[mid_i];
                let part = &req.parts[mid_i];
                let (ndx, ndy) = match side {
                    Side::Left | Side::Right => (old.dx_nm, old.dy_nm + shift),
                    Side::Bottom | Side::Top => (old.dx_nm + shift, old.dy_nm),
                };
                let nb = move_box(part.bounds, part.cx_nm, part.cy_nm, ndx, ndy, old.turn);
                let npin = move_point(part.pin, part.cx_nm, part.cy_nm, ndx, ndy, old.turn);
                if !effective_reach_ok(mid_i, npin, best, member_chain, req)
                    || !is_hard_legal(nb, Some(mid_i), None, best, req)
                {
                    continue;
                }
                best[mid_i] = PlacedState {
                    dx_nm: ndx,
                    dy_nm: ndy,
                    turn: old.turn,
                    bounds: nb,
                    pin: npin,
                    other_pin: part.other_pin.map(|op| move_point(op, part.cx_nm, part.cy_nm, ndx, ndy, old.turn)),
                    side,
                    ring,
                    canonical_turn: old.canonical_turn,
                    placed: true,
                };
                let (nc, _, _, _, _) = evaluate(best, req, pairs, chains, member_chain);
                if nc <= *best_cost + 5.0 {
                    *best_cost = nc;
                } else {
                    best[mid_i] = old;
                }
            }
        }
    }
}

struct LaneMember {
    index: usize,
    turn: i32,
    offset: i64,
}

// Each chain occupies one lane. Use its combined span about the signal
// axis, including the asymmetry introduced by turning its capacitors.
fn short_lanes(
    rows: &[(usize, Option<usize>)],
    best: &[PlacedState],
    req: &RelaxedRequest,
    side: Side,
    split: i64,
    polarity: i64,
) -> (Vec<Vec<LaneMember>>, Vec<i64>, Vec<i64>) {
    let target = |i: usize| tan_coord(req.parts[i].target, side);
    let mut lanes = Vec::new();
    let mut centers = Vec::new();
    let mut spans = Vec::new();
    for &(a, tail) in rows {
        let dir = if polarity != 0 {
            polarity
        } else if target(a) <= split {
            -1
        } else {
            1
        };
        let mut lane = Vec::new();
        let (mut low, mut high) = (0, 0);
        for i in std::iter::once(a).chain(tail) {
            let p = &req.parts[i];
            let turn = if tail.is_none() {
                best[i].turn
            } else if p.is_cap {
                preferred_wing_feed_turn(p, side, dir)
            } else {
                preferred_facing_turn(p, side)
            };
            let b = move_box(p.bounds, p.cx_nm, p.cy_nm, 0, 0, turn);
            let pin = move_point(p.pin, p.cx_nm, p.cy_nm, 0, 0, turn);
            let off = tan_center(b, side) - tan_coord(pin, side);
            low = low.min(off - tan_span(b, side) / 2);
            high = high.max(off + tan_span(b, side) / 2);
            lane.push(LaneMember { index: i, turn, offset: off });
        }
        let mid = (low + high) / 2;
        // Convert the signal-relative offsets to lane-centre offsets.
        for member in &mut lane {
            member.offset -= mid;
        }
        lanes.push(lane);
        centers.push(target(a) + mid);
        spans.push(high - low);
    }
    (lanes, centers, spans)
}

fn place_short_lanes(
    lanes: &[Vec<LaneMember>],
    projected: &[i64],
    best: &[PlacedState],
    req: &RelaxedRequest,
    side: Side,
    edge: i64,
    shift: i64,
) -> Vec<PlacedState> {
    let gap = req.comfort_gap_nm.max(req.gap_nm + req.grid_nm);
    let (nx, ny) = side_normal(side);
    let mut trial = best.to_vec();
    for (lane, center) in lanes.iter().zip(projected) {
        let mut inner = edge;
        for (ring, member) in lane.iter().enumerate() {
            let LaneMember { index: i, turn, offset: off } = *member;
            let p = &req.parts[i];
            let (dx, dy, bounds, pin) =
                place_on_row(p, turn, side, inner, center + off + shift * req.grid_nm, req.grid_nm);
            trial[i] = PlacedState {
                dx_nm: dx,
                dy_nm: dy,
                turn,
                bounds,
                pin,
                side,
                ring: ring as u8,
                other_pin: p.other_pin.map(|q| move_point(q, p.cx_nm, p.cy_nm, dx, dy, turn)),
                canonical_turn: true,
                placed: true,
            };
            inner = outer_edge(bounds, side) + (nx + ny) * gap;
        }
    }
    trial
}

// A single rotation rarely fits between tightly packed neighbours. Try the
// blocked two-part chains together, projecting the row again with the new
// widths. Keep pair reservations and existing long wings fixed.
pub(super) fn straighten_short_chains(
    best: &mut Vec<PlacedState>,
    req: &RelaxedRequest,
    pairs: &[(usize, usize)],
    chains: &[ChainInfo],
    membership: &[Option<MemberChainPos>],
) {
    let paired = |i| pairs.iter().any(|&(a, b)| i == a || i == b);
    for side in [Side::Left, Side::Right, Side::Top, Side::Bottom] {
        let mut rows = Vec::new();
        let mut blocked = false;
        for ch in chains.iter().filter(|ch| ch.side == side) {
            let &[a, b] = ch.members.as_slice() else { continue };
            let p = &req.parts[a];
            if p.is_cap
                && allowed_turns(p).len() > 1
                && !paired(a)
                && !paired(b)
                && best[a].placed
                && best[b].placed
            {
                blocked |= blocks_own_hop(&best[a], &best[b]);
                rows.push((a, Some(b)));
            }
        }
        if !blocked {
            continue;
        }
        let target = |i: usize| tan_coord(req.parts[i].target, side);
        let lo = rows.iter().map(|&(i, _)| target(i)).min().unwrap();
        let hi = rows.iter().map(|&(i, _)| target(i)).max().unwrap();
        for (i, s) in best.iter().enumerate() {
            if s.placed && s.side == side && s.ring == 0 && membership[i].is_none() && !paired(i) {
                rows.push((i, None));
            }
        }
        rows.sort_by_key(|&(i, _)| target(i));
        let mut score = evaluate(best, req, pairs, chains, membership);
        let gap = req.comfort_gap_nm.max(req.gap_nm + req.grid_nm);
        let edge = row0_edge(req.anchor, side, req.corridor_buffer_nm.max(req.gap_nm));
        let (nx, ny) = side_normal(side);
        // Slide outward if adjacent edges leave too little room to turn.
        for outward in [0, 500_000, 1_000_000, 1_750_000] {
            if rows.iter().all(|&(a, b)| b.is_none_or(|i| !blocks_own_hop(&best[a], &best[i]))) {
                break;
            }
            for polarity in [0, -1, 1] {
                let (lanes, centers, spans) = short_lanes(&rows, best, req, side, (lo + hi) / 2, polarity);
                for pitch_gap in [gap, req.gap_nm + req.grid_nm] {
                    let projected = project_row_1d(&centers, &spans, &vec![pitch_gap; rows.len() - 1]);
                    // Permit the row to slide up to 12 grid steps between neighbours.
                    for shift in -12..=12 {
                        let trial = place_short_lanes(
                            &lanes,
                            &projected,
                            best,
                            req,
                            side,
                            edge + (nx + ny) * outward,
                            shift,
                        );
                        if lanes.iter().flatten().any(|m| {
                            let i = m.index;
                            !is_hard_legal(trial[i].bounds, Some(i), None, &trial, req)
                                || !effective_reach_ok(i, trial[i].pin, &trial, membership, req)
                        }) {
                            continue;
                        }
                        let next = evaluate(&trial, req, pairs, chains, membership);
                        if next.0 < score.0 && next.1 <= score.1 && next.2 <= score.2 {
                            *best = trial;
                            score = next;
                        }
                    }
                }
            }
        }
    }
}
