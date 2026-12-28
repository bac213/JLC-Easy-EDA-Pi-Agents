use super::geom::{
    allowed_turns, blocks_exit_corridor, build_pair_indices, clear_box, effective_reach_ok,
    is_hard_legal, is_perpendicular_axis, move_box, move_point, next_row_edge, norm_coord,
    place_on_row, place_pin_on_bus, preferred_facing_turn, preferred_wing_feed_turn, row0_edge,
    tan_center, tan_coord, tan_span, target_side, within_reach,
};
use super::types::{ChainInfo, MemberChainPos, PlacedState, RelaxedRequest, Side};
use crate::{BoundsNm, PointNm};

/// 1D isotonic / spring projection for placing ordered parts cleanly along a row with uniform channels.
pub(super) fn project_row_1d(desired: &[i64], spans: &[i64], gaps: &[i64]) -> Vec<i64> {
    let m = desired.len();
    if m == 0 {
        return Vec::new();
    }
    let mut pos = desired.to_vec();
    if m == 1 {
        return pos;
    }

    // Exact Pool Adjacent Violators (PAV) algorithm for minimum L2 deviation subject to
    // `pos[k] - pos[k-1] >= (spans[k-1] + spans[k]) / 2 + gaps[k-1]`.
    // Convert to isotonic regression by subtracting cumulative minimum offsets!
    let mut offset = vec![0i64; m];
    for k in 1..m {
        let min_step = (spans[k - 1] + spans[k]) / 2 + gaps[k - 1];
        offset[k] = offset[k - 1] + min_step;
    }

    let z: Vec<f64> = (0..m).map(|k| (desired[k] - offset[k]) as f64).collect();
    // PAV blocks: (sum, count, start_idx)
    let mut blocks: Vec<(f64, usize)> = Vec::with_capacity(m);
    for &val in &z {
        blocks.push((val, 1));
        while blocks.len() >= 2 {
            let n = blocks.len();
            let prev_mean = blocks[n - 2].0 / blocks[n - 2].1 as f64;
            let cur_mean = blocks[n - 1].0 / blocks[n - 1].1 as f64;
            if prev_mean > cur_mean {
                let last = blocks.pop().unwrap();
                let prev = blocks.last_mut().unwrap();
                prev.0 += last.0;
                prev.1 += last.1;
            } else {
                break;
            }
        }
    }

    let mut idx = 0usize;
    for (sum, count) in blocks {
        let mean = sum / count as f64;
        for _ in 0..count {
            pos[idx] = mean.round() as i64 + offset[idx];
            idx += 1;
        }
    }
    pos
}

/// Emergency fallback placement for a single part if structured 1D packing couldn't fit it on its preferred ring.
fn fallback_place_single(
    idx: usize,
    side: Side,
    ring_hint: u8,
    states: &[PlacedState],
    member_chain: &[Option<MemberChainPos>],
    req: &RelaxedRequest,
) -> Option<PlacedState> {
    let part = &req.parts[idx];
    let grid = req.grid_nm.max(1);
    let mc = member_chain[idx];
    let is_wing_feed = mc.map_or(false, |m| m.len >= 3 && m.is_feed_tip);
    let pref_turn = if let Some(m) = mc {
        if is_wing_feed {
            preferred_wing_feed_turn(part, side, m.wing_dir)
        } else {
            preferred_facing_turn(part, side)
        }
    } else {
        preferred_facing_turn(part, side)
    };

    let mut turns = vec![pref_turn];
    for &t in allowed_turns(part) {
        if t != pref_turn {
            turns.push(t);
        }
    }

    let row0_gap = req.corridor_buffer_nm.max(req.gap_nm);
    let row_gap = req.comfort_gap_nm.max(req.gap_nm);
    let step_tan = (grid * 4).max(200_000);
    let step_norm = (grid * 5).max(250_000);

    // For chain tail members, anchor search around the previous chain member's pad in `wing_dir`!
    let prev_pin = mc.and_then(|m| m.prev_member).and_then(|p| {
        if states[p].placed {
            Some(states[p].pin)
        } else {
            None
        }
    });
    let ref_anchor_pt = prev_pin.unwrap_or(part.target);

    for &turn in &turns {
        let canonical = turn == pref_turn || is_perpendicular_axis(part, turn, side);
        let rot_box = move_box(part.bounds, part.cx_nm, part.cy_nm, 0, 0, turn);
        let base_edge = if ring_hint > 0 {
            next_row_edge(states, req.anchor, side, ring_hint, row0_gap, row_gap)
        } else {
            row0_edge(req.anchor, side, req.gap_nm)
        };
        let pin_tan_off =
            tan_coord(move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, turn), side) - tan_center(rot_box, side);
        let ideal_tan = tan_coord(ref_anchor_pt, side) - pin_tan_off;

        let mut best_cand: Option<(f64, PlacedState)> = None;
        for out_k in 0..24i64 {
            let edge = match side {
                Side::Left | Side::Bottom => base_edge - out_k * step_norm,
                Side::Right | Side::Top => base_edge + out_k * step_norm,
            };
            for lat_k in 0..34i64 {
                let signs: &[i64] = if lat_k == 0 {
                    &[0]
                } else if let Some(m) = mc {
                    if m.pos > 0 {
                        if m.wing_dir > 0 {
                            &[lat_k, -lat_k]
                        } else {
                            &[-lat_k, lat_k]
                        }
                    } else {
                        &[lat_k, -lat_k]
                    }
                } else {
                    &[lat_k, -lat_k]
                };
                for &s in signs {
                    let tan_c = ideal_tan + s * step_tan;
                    let (dx, dy, bounds, pin) = place_on_row(part, turn, side, edge, tan_c, grid);
                    if !effective_reach_ok(idx, pin, states, member_chain, req)
                        || !is_hard_legal(bounds, Some(idx), None, states, req)
                    {
                        continue;
                    }
                    let wire = ((pin.x_nm - ref_anchor_pt.x_nm) as f64)
                        .hypot((pin.y_nm - ref_anchor_pt.y_nm) as f64);
                    let mut exit_pen = 0.0;
                    for ex in &req.exit_pins {
                        if blocks_exit_corridor(bounds, ex, req.anchor, 150_000, 1_650_000) {
                            exit_pen += 2_000_000.0;
                        }
                    }
                    // Penalize drifting opposite to wing_dir for chain tail members
                    let mut wing_pen = 0.0;
                    if let (Some(m), Some(pp)) = (mc, prev_pin) {
                        if (tan_coord(pin, side) - tan_coord(pp, side)) * m.wing_dir < 0 {
                            wing_pen += 3_000_000.0;
                        }
                    }
                    let score = wire + exit_pen + wing_pen + (out_k as f64 * 120_000.0);
                    if best_cand.as_ref().map_or(true, |(bs, _)| score < *bs) {
                        let other_pin = part
                            .other_pin
                            .map(|op| move_point(op, part.cx_nm, part.cy_nm, dx, dy, turn));
                        best_cand = Some((
                            score,
                            PlacedState {
                                dx_nm: dx,
                                dy_nm: dy,
                                turn,
                                bounds,
                                pin,
                                other_pin,
                                side,
                                ring: if out_k == 0 { ring_hint } else { ring_hint.saturating_add(1) },
                                canonical_turn: canonical,
                                placed: true,
                            },
                        ));
                    }
                }
            }
            if best_cand.is_some() && out_k >= 2 {
                break;
            }
        }
        if let Some((_, st)) = best_cand {
            return Some(st);
        }
    }
    None
}

/// Seed a 3+ part RC/LC power-filter inline daisy-chain wing (`[hf_cap, ..., bulk_cap, feed_resistor]`).
/// Places the HF cap directly opposite its IC pin on Row 0, then extends bulk caps and the outer
/// series feed resistor strictly outward in `chain.wing_dir` with signal pads aligned on ONE straight
/// horizontal/vertical bus — zero T-stubs, zero bulk-cap drift, zero intrusion behind center pairs!
fn seed_inline_wing_chain(
    chain: &ChainInfo,
    states: &mut [PlacedState],
    member_chain: &[Option<MemberChainPos>],
    req: &RelaxedRequest,
) {
    let side = chain.side;
    let wing_dir = chain.wing_dir;
    let grid = req.grid_nm.max(1);
    let row0_gap = req.corridor_buffer_nm.max(req.gap_nm);
    let comfort = req.comfort_gap_nm.max(req.gap_nm);
    let edge0 = row0_edge(req.anchor, side, row0_gap);

    let gap_trials = [comfort, ((comfort + req.gap_nm) / 2).max(req.gap_nm), req.gap_nm];
    let m = chain.members.len();

    for &chan_gap in &gap_trials {
        // Try slight outward normal shifts of the wing if obstacles hug Row 0
        for row_shift in 0..4i64 {
            let eff_edge = match side {
                Side::Left | Side::Bottom => edge0 - row_shift * 300_000,
                Side::Right | Side::Top => edge0 + row_shift * 300_000,
            };
            // A wide bridge can require more than 1.25 mm of lateral
            // displacement. Try the nearest legal whole bank before splitting.
            let max_shift = req.max_reach_nm.min(tan_span(req.anchor, side) / 2);
            for nudge_k in 0..=(max_shift / grid).min(128) {
                let mut trial: Vec<(usize, PlacedState)> = Vec::with_capacity(m);
                let mut bus_norm: Option<i64> = None;
                let mut prev_outer_tan: Option<i64> = None;
                let mut all_ok = true;

                for (pos, &idx) in chain.members.iter().enumerate() {
                    let part = &req.parts[idx];
                    let is_feed_tip = pos + 1 == m && !part.is_cap;
                    let candidate_turns: Vec<i32> = if is_feed_tip {
                        let wt = preferred_wing_feed_turn(part, side, wing_dir);
                        let pt = preferred_facing_turn(part, side);
                        if wt == pt { vec![wt] } else { vec![wt, pt] }
                    } else {
                        vec![preferred_facing_turn(part, side)]
                    };

                    let mut placed_member: Option<PlacedState> = None;
                    for &turn in &candidate_turns {
                        let rot_box = move_box(part.bounds, part.cx_nm, part.cy_nm, 0, 0, turn);
                        let rot_pin = move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, turn);
                        let span_t = tan_span(rot_box, side);
                        let pin_tan_off = tan_coord(rot_pin, side) - tan_center(rot_box, side);

                        let desired_tan_c = if pos == 0 {
                            tan_coord(part.target, side) - pin_tan_off + wing_dir * nudge_k * grid
                        } else {
                            let edge_t = prev_outer_tan.unwrap();
                            edge_t + wing_dir * (chan_gap + span_t / 2)
                        };

                        let (dx, dy, bounds, pin) = if pos == 0 {
                            place_on_row(part, turn, side, eff_edge, desired_tan_c, grid)
                        } else {
                            let target_bus = bus_norm.unwrap();
                            let (d1, d2, b1, p1) =
                                place_pin_on_bus(part, turn, side, target_bus, desired_tan_c, grid);
                            // Ensure inner edge doesn't encroach closer to anchor than `eff_edge`
                            let encroach = match side {
                                Side::Left => b1.max_x_nm > eff_edge + grid,
                                Side::Right => b1.min_x_nm < eff_edge - grid,
                                Side::Bottom => b1.max_y_nm > eff_edge + grid,
                                Side::Top => b1.min_y_nm < eff_edge - grid,
                            };
                            if encroach {
                                place_on_row(part, turn, side, eff_edge, desired_tan_c, grid)
                            } else {
                                (d1, d2, b1, p1)
                            }
                        };

                        let legal_existing = is_hard_legal(bounds, Some(idx), None, states, req);
                        let legal_trial = trial
                            .iter()
                            .all(|(_, st)| clear_box(st.bounds, bounds, req.gap_nm));
                        let reach_ok = if pos == 0 {
                            within_reach(pin, part.target, req.max_reach_nm)
                        } else {
                            let prev_pin = trial[pos - 1].1.pin;
                            within_reach(pin, part.target, req.max_reach_nm.max(16_000_000))
                                && within_reach(pin, prev_pin, 6_500_000)
                        };
                        if legal_existing && legal_trial && reach_ok {
                            let other_pin = part
                                .other_pin
                                .map(|op| move_point(op, part.cx_nm, part.cy_nm, dx, dy, turn));
                            placed_member = Some(PlacedState {
                                dx_nm: dx,
                                dy_nm: dy,
                                turn,
                                bounds,
                                pin,
                                other_pin,
                                side,
                                ring: 0,
                                canonical_turn: true,
                                placed: true,
                            });
                            break;
                        }
                    }

                    if let Some(st) = placed_member {
                        if pos == 0 {
                            bus_norm = Some(norm_coord(st.pin, side));
                        }
                        prev_outer_tan = Some(match (side, wing_dir > 0) {
                            (Side::Bottom | Side::Top, true) => st.bounds.max_x_nm,
                            (Side::Bottom | Side::Top, false) => st.bounds.min_x_nm,
                            (Side::Left | Side::Right, true) => st.bounds.max_y_nm,
                            (Side::Left | Side::Right, false) => st.bounds.min_y_nm,
                        });
                        trial.push((idx, st));
                    } else {
                        all_ok = false;
                        break;
                    }
                }

                if all_ok {
                    for (idx, st) in trial {
                        states[idx] = st;
                    }
                    return;
                }
            }
        }
    }

    // Partial wing fallback: place member by member outward along `wing_dir` so no bulk cap (e.g. C84) is ever lost
    for &idx in &chain.members {
        if !states[idx].placed {
            if let Some(st) = fallback_place_single(idx, side, 0, states, member_chain, req) {
                states[idx] = st;
            }
        }
    }
}

/// Stage 1: Deterministic structured row seeding — inline RC wings + flanked 1R+1C rows + 1D ordered packing.
pub(super) fn seed_structured_rows(
    req: &RelaxedRequest,
    partner: &[Option<usize>],
    chains: &[ChainInfo],
    member_chain: &[Option<MemberChainPos>],
) -> Vec<PlacedState> {
    let n = req.parts.len();
    let mut states = vec![
        PlacedState {
            dx_nm: 0,
            dy_nm: 0,
            turn: 0,
            bounds: BoundsNm {
                min_x_nm: 0,
                min_y_nm: 0,
                max_x_nm: 0,
                max_y_nm: 0,
            },
            pin: PointNm { x_nm: 0, y_nm: 0 },
            other_pin: None,
            side: Side::Right,
            ring: 0,
            canonical_turn: true,
            placed: false,
        };
        n
    ];

    let grid = req.grid_nm.max(1);
    let row0_gap = req.corridor_buffer_nm.max(req.gap_nm);
    let comfort = req.comfort_gap_nm.max(req.gap_nm);
    let sides = [Side::Top, Side::Bottom, Side::Left, Side::Right];

    // Phase A: Seed all 3+ part inline RC/LC power-filter wings FIRST so their laser-straight bus
    // extends cleanly outward in `wing_dir` without getting broken up by unrelated passives.
    let mut wing_seeded = vec![false; n];
    for ch in chains {
        if ch.members.len() >= 3 {
            seed_inline_wing_chain(ch, &mut states, member_chain, req);
            for &idx in &ch.members {
                if states[idx].placed {
                    wing_seeded[idx] = true;
                }
            }
        }
    }

    // Group remaining parts by target side
    let mut by_side: [Vec<usize>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for i in 0..n {
        if wing_seeded[i] {
            continue;
        }
        let s = target_side(req.parts[i].target, req.anchor);
        by_side[s as usize].push(i);
    }

    for &side in &sides {
        let side_parts = &by_side[side as usize];
        if side_parts.is_empty() {
            continue;
        }

        // Canonical perpendicular turn & spans for each part on this side
        let anchor_edge_span = match side {
            Side::Left | Side::Right => req.anchor.max_y_nm - req.anchor.min_y_nm,
            Side::Bottom | Side::Top => req.anchor.max_x_nm - req.anchor.min_x_nm,
        };

        let mut ring1: Vec<usize> = Vec::new();
        let mut candidates_r0: Vec<usize> = Vec::new();

        // Allow 2-part RC/bypass chains (e.g. `R32+C89`, `R33+C90`, `R34+C96`, `C95+C94`) to TRY
        // flanking cleanly side-by-side in Ring 0 first! Only evict chain outer members (`pos > 0`)
        // to Ring 1 if Ring 0 overflows — and NEVER evict an HF inner cap (`pos == 0`) ahead of its tail!
        for &idx in side_parts {
            let p = &req.parts[idx];
            let is_2chain_tail = member_chain[idx].map_or(false, |m| m.len == 2 && m.pos == 1);
            let has_inner_same_net = !is_2chain_tail
                && p.priority < 0
                && side_parts
                    .iter()
                    .any(|&other| other != idx && req.parts[other].net == p.net && req.parts[other].priority > p.priority);
            if has_inner_same_net {
                ring1.push(idx);
            } else {
                candidates_r0.push(idx);
            }
        }

        let part_tan_w = |idx: usize| -> i64 {
            let p = &req.parts[idx];
            let t = preferred_facing_turn(p, side);
            tan_span(move_box(p.bounds, p.cx_nm, p.cy_nm, 0, 0, t), side)
        };
        let row0_budget = anchor_edge_span + 3_200_000;
        let total_w = |list: &[usize]| -> i64 {
            if list.is_empty() {
                return 0;
            }
            let sum_parts: i64 = list.iter().map(|&i| part_tan_w(i)).sum();
            sum_parts + (list.len() as i64 - 1) * comfort
        };

        // Sort eviction priority: chain tails (`pos > 0`) & lowest priority first; NEVER evict a chain head (`pos == 0`) while its tail is still in Ring 0!
        while total_w(&candidates_r0) > row0_budget && candidates_r0.len() > 2 {
            let evict_pos = candidates_r0
                .iter()
                .enumerate()
                .min_by(|&(_, &a), &(_, &b)| {
                    let pa = &req.parts[a];
                    let pb = &req.parts[b];
                    let head_a = member_chain[a].map_or(0i32, |m| if m.pos == 0 { 1 } else { -1 });
                    let head_b = member_chain[b].map_or(0i32, |m| if m.pos == 0 { 1 } else { -1 });
                    let wa = part_tan_w(a);
                    let wb = part_tan_w(b);
                    head_a
                        .cmp(&head_b)
                        .then_with(|| pa.priority.cmp(&pb.priority))
                        .then_with(|| wb.cmp(&wa))
                        .then_with(|| pa.id.cmp(&pb.id))
                })
                .map(|(pos, _)| pos);
            let Some(pos) = evict_pos else { break };
            let chosen = candidates_r0.remove(pos);
            ring1.push(chosen);
            if let Some(mate) = partner[chosen] {
                if let Some(mpos) = candidates_r0.iter().position(|&x| x == mate) {
                    candidates_r0.remove(mpos);
                    ring1.push(mate);
                }
            }
        }
        let mut ring0 = candidates_r0;

        // Ensure symmetric pairs are never split across rings
        for &(a, b) in &build_pair_indices(req).0 {
            let a_in_0 = ring0.contains(&a);
            let b_in_0 = ring0.contains(&b);
            let a_in_1 = ring1.contains(&a);
            let b_in_1 = ring1.contains(&b);
            if a_in_0 && b_in_1 {
                ring0.retain(|&x| x != a);
                ring1.push(a);
            } else if b_in_0 && a_in_1 {
                ring0.retain(|&x| x != b);
                ring1.push(b);
            }
        }

        // Pack Ring 0 first, then Ring 1 (any overflow from Ring 0 spills neatly into Ring 1)
        let mut overflow_to_r1: Vec<usize> = Vec::new();
        let mut overflow_to_fallback: Vec<(usize, u8)> = Vec::new();

        for ring_idx in 0u8..2u8 {
            let mut row_list = if ring_idx == 0 {
                ring0.clone()
            } else {
                let mut combined = ring1.clone();
                combined.extend(overflow_to_r1.drain(..));
                combined
            };
            if row_list.is_empty() {
                continue;
            }

            // Compute desired tangential position for each part BEFORE sorting so 2-part chain tails
            // (`R32` left of `C89`, `R33` right of `C90`, `R34` above `C96`) flank cleanly on their `wing_dir` side!
            let desired_tan_for = |idx: usize| -> i64 {
                let p = &req.parts[idx];
                let t = preferred_facing_turn(p, side);
                let rot_box = move_box(p.bounds, p.cx_nm, p.cy_nm, 0, 0, t);
                let rot_pin = move_point(p.pin, p.cx_nm, p.cy_nm, 0, 0, t);
                let pin_off = tan_coord(rot_pin, side) - tan_center(rot_box, side);
                let base_tan = tan_coord(p.target, side) - pin_off;
                if let Some(mc) = member_chain[idx] {
                    if mc.pos > 0 && ring_idx == 0 {
                        if let Some(prev) = mc.prev_member {
                            let w_prev = part_tan_w(prev);
                            let w_cur = tan_span(rot_box, side);
                            return base_tan + mc.wing_dir * ((w_prev + w_cur) / 2 + comfort);
                        }
                    }
                }
                base_tan
            };

            // Sort strictly by desired tangential coordinate -> guarantees 0 crossings AND proper wing flanking!
            row_list.sort_by(|&a, &b| {
                desired_tan_for(a)
                    .cmp(&desired_tan_for(b))
                    .then_with(|| req.parts[a].id.cmp(&req.parts[b].id))
            });

            let edge = if ring_idx == 0 {
                row0_edge(req.anchor, side, row0_gap)
            } else {
                next_row_edge(&states, req.anchor, side, 1, row0_gap, comfort)
            };

            let turns: Vec<i32> = row_list
                .iter()
                .map(|&i| preferred_facing_turn(&req.parts[i], side))
                .collect();
            let spans: Vec<i64> = row_list
                .iter()
                .zip(turns.iter())
                .map(|(&i, &t)| {
                    let p = &req.parts[i];
                    tan_span(move_box(p.bounds, p.cx_nm, p.cy_nm, 0, 0, t), side)
                })
                .collect();
            let desired_tans: Vec<i64> = row_list.iter().map(|&i| desired_tan_for(i)).collect();

            // Try comfortable channel spacing first, then smoothly relax toward hard gap if tight
            let gap_trials = [comfort, ((comfort + req.gap_nm) / 2).max(req.gap_nm), req.gap_nm];
            let mut placed_row = false;

            for &chan_gap in &gap_trials {
                // Build pairwise gaps: symmetric pairs and same-chain neighbors stay tightly coupled
                let mut gaps = Vec::with_capacity(row_list.len().saturating_sub(1));
                for k in 0..row_list.len().saturating_sub(1) {
                    let a = row_list[k];
                    let b = row_list[k + 1];
                    let is_pair = partner[a] == Some(b);
                    let same_chain = member_chain[a]
                        .zip(member_chain[b])
                        .map_or(false, |(ma, mb)| ma.chain_idx == mb.chain_idx);
                    let g = if is_pair || same_chain {
                        (req.gap_nm + 150_000).min(chan_gap)
                    } else {
                        let ta = tan_coord(req.parts[a].target, side);
                        let tb = tan_coord(req.parts[b].target, side);
                        let has_exit_between = ring_idx == 0
                            && req.exit_pins.iter().any(|ex| {
                                ex.side == side && {
                                    let et = match side {
                                        Side::Left | Side::Right => ex.y_nm,
                                        Side::Bottom | Side::Top => ex.x_nm,
                                    };
                                    et > ta.min(tb) && et < ta.max(tb)
                                }
                            });
                        if has_exit_between {
                            chan_gap.max(700_000)
                        } else {
                            chan_gap
                        }
                    };
                    gaps.push(g);
                }

                let projected = project_row_1d(&desired_tans, &spans, &gaps);
                let mut trial_states: Vec<(usize, PlacedState)> = Vec::with_capacity(row_list.len());
                let mut all_ok = true;

                for (k, &idx) in row_list.iter().enumerate() {
                    let part = &req.parts[idx];
                    let turn = turns[k];
                    let (dx, dy, bounds, pin) = place_on_row(part, turn, side, edge, projected[k], grid);
                    let legal_existing = is_hard_legal(bounds, Some(idx), None, &states, req);
                    let legal_row = trial_states
                        .iter()
                        .all(|(_, st)| clear_box(st.bounds, bounds, req.gap_nm));
                    if !effective_reach_ok(idx, pin, &states, member_chain, req) || !legal_existing || !legal_row {
                        all_ok = false;
                        break;
                    }
                    let other_pin = part
                        .other_pin
                        .map(|op| move_point(op, part.cx_nm, part.cy_nm, dx, dy, turn));
                    trial_states.push((
                        idx,
                        PlacedState {
                            dx_nm: dx,
                            dy_nm: dy,
                            turn,
                            bounds,
                            pin,
                            other_pin,
                            side,
                            ring: ring_idx,
                            canonical_turn: is_perpendicular_axis(part, turn, side),
                            placed: true,
                        },
                    ));
                }

                if all_ok {
                    for (idx, st) in trial_states {
                        states[idx] = st;
                    }
                    placed_row = true;
                    break;
                }
            }

            // Partial row placement: place as many as cleanly fit on `edge`, spill the rest
            if !placed_row {
                let gaps = vec![req.gap_nm; row_list.len().saturating_sub(1)];
                let projected = project_row_1d(&desired_tans, &spans, &gaps);
                for (k, &idx) in row_list.iter().enumerate() {
                    let part = &req.parts[idx];
                    let turn = turns[k];
                    let (dx, dy, bounds, pin) = place_on_row(part, turn, side, edge, projected[k], grid);
                    if effective_reach_ok(idx, pin, &states, member_chain, req)
                        && is_hard_legal(bounds, Some(idx), None, &states, req)
                    {
                        let other_pin = part
                            .other_pin
                            .map(|op| move_point(op, part.cx_nm, part.cy_nm, dx, dy, turn));
                        states[idx] = PlacedState {
                            dx_nm: dx,
                            dy_nm: dy,
                            turn,
                            bounds,
                            pin,
                            other_pin,
                            side,
                            ring: ring_idx,
                            canonical_turn: is_perpendicular_axis(part, turn, side),
                            placed: true,
                        };
                    } else if ring_idx == 0 {
                        overflow_to_r1.push(idx);
                    } else {
                        overflow_to_fallback.push((idx, ring_idx));
                    }
                }
            }
        }

        // Fallback for any stubborn obstacle-blocked parts
        for (idx, r_hint) in overflow_to_fallback {
            if !states[idx].placed {
                if let Some(st) = fallback_place_single(idx, side, r_hint, &states, member_chain, req) {
                    states[idx] = st;
                }
            }
        }
    }

    // Final safety check: any part still unplaced gets a fallback attempt
    for i in 0..n {
        if !states[i].placed {
            let s = target_side(req.parts[i].target, req.anchor);
            if let Some(st) = fallback_place_single(i, s, 0, &states, member_chain, req) {
                states[i] = st;
            }
        }
    }

    states
}
