use super::geom::{
    blocks_exit_corridor, blocks_own_hop, box_dist_gap, inner_edge, is_perpendicular_axis,
    norm_coord, tan_center, tan_coord,
};
use super::types::{ChainInfo, MemberChainPos, PlacedState, RelaxedRequest};
use crate::{proper_cross, segment_intersects_box, PointNm};

pub(super) fn evaluate(
    states: &[PlacedState],
    req: &RelaxedRequest,
    pairs: &[(usize, usize)],
    chains: &[ChainInfo],
    member_chain: &[Option<MemberChainPos>],
) -> (f64, usize, usize, usize, i64) {
    let mut cost: f64 = 0.0;
    let mut crossings = 0usize;
    let mut blocked_exits = 0usize;
    let mut crowded_pairs = 0usize;
    let mut total_wire_nm: i64 = 0;

    // 1.55 mm escape ray off anchor box matches TS placementQuality.ts
    let corridor_half_w = 150_000i64;
    let corridor_reach = 1_650_000i64;
    let row0_target_gap = req.corridor_buffer_nm.max(req.gap_nm);

    // Precompute each part's real electrical connection endpoint:
    // - standalone part or `pos == 0` HF cap connects directly to IC pin `p.target`
    // - chain outer member (`pos >= 1`) connects in daisy-chain order to `states[prev].pin`!
    let eff_target = |i: usize| -> PointNm {
        if let Some(mc) = member_chain[i] {
            if let Some(prev) = mc.prev_member {
                if states[prev].placed {
                    return states[prev].pin;
                }
            }
        }
        req.parts[i].target
    };

    for i in 0..states.len() {
        let s = &states[i];
        let p = &req.parts[i];
        if !s.placed {
            cost += 10_000_000.0;
            continue;
        }
        let mc = member_chain[i];
        let is_wing_feed = mc.map_or(false, |m| m.len >= 3 && m.is_feed_tip);
        let target_pt = eff_target(i);

        // Strongly penalize non-canonical (sideways) orientation so parts stay uniformly aligned
        if !s.canonical_turn {
            cost += 25_000.0;
        }

        // True electrical wirelength: direct to IC for standalone/HF-cap, hop-to-prev for daisy-chain members!
        let dx = (s.pin.x_nm - target_pt.x_nm) as f64;
        let dy = (s.pin.y_nm - target_pt.y_nm) as f64;
        let dist = (dx * dx + dy * dy).sqrt();
        total_wire_nm += dist as i64;
        cost += (dist / 1_000_000.0) * 320.0;

        // Tangential alignment with IC pin (only for standalone / HF cap directly feeding an IC pin!)
        if mc.map_or(true, |m| m.pos == 0) {
            let tan_err_mm = (tan_coord(s.pin, s.side) - tan_coord(p.target, s.side)).abs() as f64 / 1_000_000.0;
            cost += tan_err_mm * 140.0;
        }

        // Soft anchor fanout corridor buffer (without double-stacking on assembly clearance)
        let anchor_gap = box_dist_gap(s.bounds, req.anchor);
        if anchor_gap < row0_target_gap {
            let deficit_mm = (row0_target_gap - anchor_gap) as f64 / 1_000_000.0;
            cost += deficit_mm * deficit_mm * 1_600.0;
        }

        // Pad facing check:
        // - For inline wing feed resistor (`R30`/`R31`), its `pin` must be closer to `prev` bulk cap than `other_pin` (supply rail)!
        // - For all other parts, `pin` must be closer to IC target than `other_pin`!
        if let Some(other) = s.other_pin {
            let ref_pt = if is_wing_feed { target_pt } else { p.target };
            let d_pin = ((s.pin.x_nm - ref_pt.x_nm) as f64).hypot((s.pin.y_nm - ref_pt.y_nm) as f64);
            let d_other = ((other.x_nm - ref_pt.x_nm) as f64).hypot((other.y_nm - ref_pt.y_nm) as f64);
            if d_pin > d_other + 50_000.0 {
                cost += 8_000.0;
            }
        }

        // Critical exit corridor obstructions
        for ex in &req.exit_pins {
            if blocks_exit_corridor(s.bounds, ex, req.anchor, corridor_half_w, corridor_reach) {
                blocked_exits += 1;
                cost += 6_000.0;
            }
        }

        // Direct sightline obstruction against fixed obstacles
        for &obs in &req.obstacles {
            if segment_intersects_box(s.pin, target_pt, obs) {
                cost += 9_000.0;
            }
        }

        // Pairwise checks
        for j in (i + 1)..states.len() {
            let s2 = &states[j];
            if !s2.placed {
                continue;
            }
            let p2 = &req.parts[j];
            let mc2 = member_chain[j];
            let target_pt2 = eff_target(j);

            if p.net != p2.net && proper_cross(s.pin, target_pt, s2.pin, target_pt2) {
                crossings += 1;
                cost += 15_000.0;
            }

            // Direct sightline obstruction: flyline of i passing through body of j (or vice versa)
            if p.net != p2.net {
                if segment_intersects_box(s.pin, target_pt, s2.bounds) {
                    cost += 10_000.0;
                }
                if segment_intersects_box(s2.pin, target_pt2, s.bounds) {
                    cost += 10_000.0;
                }
            }

            // Comfortable routing channel spacing
            let pair_gap = box_dist_gap(s.bounds, s2.bounds);
            if pair_gap < req.comfort_gap_nm {
                crowded_pairs += 1;
                let deficit_mm = (req.comfort_gap_nm - pair_gap) as f64 / 1_000_000.0;
                cost += deficit_mm * deficit_mm * 1_200.0;
            }

            // Decoupling / priority inner-ring ordering on same net
            if p.net == p2.net && p.priority != p2.priority {
                let d1 = ((s.pin.x_nm - p.target.x_nm) as f64).hypot((s.pin.y_nm - p.target.y_nm) as f64);
                let d2 = ((s2.pin.x_nm - p2.target.x_nm) as f64).hypot((s2.pin.y_nm - p2.target.y_nm) as f64);
                if p.priority > p2.priority && d1 > d2 + 150_000.0 {
                    cost += 5_000.0 + ((d1 - d2) / 1_000_000.0) * 800.0;
                } else if p2.priority > p.priority && d2 > d1 + 150_000.0 {
                    cost += 5_000.0 + ((d2 - d1) / 1_000_000.0) * 800.0;
                }
            }

            // STRONG inner-edge flush alignment for same-side, same-ring neighbors!
            // Align the signal pads instead of the body axes for wings
            // and for short chains turned across two rows.
            let on_bus = |m: MemberChainPos| {
                let ids = &chains[m.chain_idx].members;
                m.len >= 3 || (states[ids[0]].ring != states[ids[1]].ring
                    && !is_perpendicular_axis(&req.parts[ids[0]], states[ids[0]].turn, chains[m.chain_idx].side))
            };
            let is_wing_bus_pair = mc.is_some_and(on_bus) || mc2.is_some_and(on_bus);
            if s.side == s2.side && s.ring == s2.ring && !is_wing_bus_pair {
                let edge_diff = (inner_edge(s.bounds, s.side) - inner_edge(s2.bounds, s2.side)).abs();
                if edge_diff > req.grid_nm {
                    cost += (edge_diff as f64 / 1_000_000.0) * 4_500.0;
                }
                // Penalize mixed orientation axes on the same side
                if is_perpendicular_axis(p, s.turn, s.side) != is_perpendicular_axis(p2, s2.turn, s2.side) {
                    cost += 6_000.0;
                }
            }
        }
    }

    // Symmetric pair cohesion (e.g. R22 & R21 on ADC_Q- / ADC_Q+)
    for &(a, b) in pairs {
        let sa = &states[a];
        let sb = &states[b];
        if !sa.placed || !sb.placed {
            continue;
        }
        if sa.side != sb.side || sa.ring != sb.ring {
            cost += 12_000.0;
        } else {
            let edge_diff = (inner_edge(sa.bounds, sa.side) - inner_edge(sb.bounds, sb.side)).abs();
            if edge_diff > req.grid_nm {
                cost += 8_000.0 + (edge_diff as f64 / 1_000_000.0) * 6_000.0;
            }
            // Keep pair members adjacent & closely coupled along tangential axis
            let pair_gap = box_dist_gap(sa.bounds, sb.bounds);
            let max_pair_gap = (req.comfort_gap_nm + 350_000).max(850_000);
            if pair_gap > max_pair_gap {
                let excess_mm = (pair_gap - max_pair_gap) as f64 / 1_000_000.0;
                cost += 4_000.0 + excess_mm * 3_500.0;
            }
            // Match target pin tangential order
            let ta = tan_coord(req.parts[a].target, sa.side);
            let tb = tan_coord(req.parts[b].target, sb.side);
            let pa = tan_center(sa.bounds, sa.side);
            let pb = tan_center(sb.bounds, sb.side);
            if (ta < tb && pa > pb) || (ta > tb && pa < pb) {
                cost += 14_000.0;
            }
        }
    }

    // RC/LC power-filter inline daisy-chain flow:
    // Every chain is ordered `[hf_cap_closest_to_ic, ..., bulk_cap, series_feed_resistor]`.
    // Enforce strictly increasing distance from the IC pin (zero T-stub bypass!) and laser-straight
    // collinear pad alignment along the wing direction so current MUST pass through every cap!
    for ch in chains {
        let idxs: Vec<usize> = ch.members.iter().copied().filter(|&i| states[i].placed).collect();
        if idxs.len() < 2 {
            continue;
        }
        let anchor_pin = req.parts[idxs[0]].target;
        let is_wing = ch.members.len() >= 3;
        for k in 0..(idxs.len() - 1) {
            let a = idxs[k];
            let b = idxs[k + 1];
            let sa = &states[a];
            let sb = &states[b];
            if sa.side != sb.side {
                cost += 25_000.0;
            }
            let da = ((sa.pin.x_nm - anchor_pin.x_nm) as f64).hypot((sa.pin.y_nm - anchor_pin.y_nm) as f64);
            let db = ((sb.pin.x_nm - anchor_pin.x_nm) as f64).hypot((sb.pin.y_nm - anchor_pin.y_nm) as f64);
            // Strongly penalize T-stub / RC inversion where outer cap or series feed sits closer to IC than inner cap
            if db < da + 100_000.0 {
                let deficit_mm = (da + 100_000.0 - db) / 1_000_000.0;
                cost += 35_000.0 + deficit_mm * 5_000.0;
            }
            if !is_wing && req.parts[a].is_cap && blocks_own_hop(sa, sb) {
                cost += 9_000.0;
            }
            if is_wing {
                // Enforce monotone outward expansion along `ch.wing_dir` and bus-aligned signal pads!
                let ta = tan_coord(sa.pin, ch.side);
                let tb = tan_coord(sb.pin, ch.side);
                if (tb - ta) * ch.wing_dir <= 0 {
                    cost += 28_000.0;
                }
                let norm_err_mm = (norm_coord(sa.pin, ch.side) - norm_coord(sb.pin, ch.side)).abs() as f64 / 1_000_000.0;
                cost += norm_err_mm * 3_200.0;
            }
            let hdx = (sa.pin.x_nm - sb.pin.x_nm).abs() as f64 / 1_000_000.0;
            let hdy = (sa.pin.y_nm - sb.pin.y_nm).abs() as f64 / 1_000_000.0;
            let hop_dist = hdx.hypot(hdy);
            let axis_err = hdx.min(hdy);
            cost += axis_err * 900.0;
            if hop_dist > 3.5 {
                cost += (hop_dist - 3.5) * 2_200.0;
            }
        }
    }

    (cost, crossings, blocked_exits, crowded_pairs, total_wire_nm)
}
