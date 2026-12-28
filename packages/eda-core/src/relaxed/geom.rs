use super::types::{ChainInfo, ExitPin, MemberChainPos, PlacedState, RelaxedPart, RelaxedRequest, Side};
use crate::{segment_intersects_box, BoundsNm, PointNm};

#[inline]
pub(super) fn clear_box(a: BoundsNm, b: BoundsNm, gap: i64) -> bool {
    a.max_x_nm + gap <= b.min_x_nm
        || b.max_x_nm + gap <= a.min_x_nm
        || a.max_y_nm + gap <= b.min_y_nm
        || b.max_y_nm + gap <= a.min_y_nm
}

#[inline]
pub(super) fn contains_box(outer: BoundsNm, inner: BoundsNm) -> bool {
    outer.min_x_nm <= inner.min_x_nm
        && outer.min_y_nm <= inner.min_y_nm
        && outer.max_x_nm >= inner.max_x_nm
        && outer.max_y_nm >= inner.max_y_nm
}

/// Exact integer-nm CCW rotation around `(cx, cy)` followed by `(dx, dy)`, matching TS `pose.ts`.
#[inline]
pub(super) fn move_point(p: PointNm, cx: i64, cy: i64, dx: i64, dy: i64, turn: i32) -> PointNm {
    let x = p.x_nm - cx;
    let y = p.y_nm - cy;
    let u = cx + dx;
    let v = cy + dy;
    match turn {
        90 => PointNm { x_nm: u - y, y_nm: v + x },
        180 => PointNm { x_nm: u - x, y_nm: v - y },
        270 => PointNm { x_nm: u + y, y_nm: v - x },
        _ => PointNm { x_nm: p.x_nm + dx, y_nm: p.y_nm + dy },
    }
}

#[inline]
pub(super) fn move_box(b: BoundsNm, cx: i64, cy: i64, dx: i64, dy: i64, turn: i32) -> BoundsNm {
    let a = move_point(PointNm { x_nm: b.min_x_nm, y_nm: b.min_y_nm }, cx, cy, dx, dy, turn);
    let z = move_point(PointNm { x_nm: b.max_x_nm, y_nm: b.max_y_nm }, cx, cy, dx, dy, turn);
    BoundsNm {
        min_x_nm: a.x_nm.min(z.x_nm),
        min_y_nm: a.y_nm.min(z.y_nm),
        max_x_nm: a.x_nm.max(z.x_nm),
        max_y_nm: a.y_nm.max(z.y_nm),
    }
}

#[inline]
pub(super) fn box_dist_gap(a: BoundsNm, b: BoundsNm) -> i64 {
    let dx = (b.min_x_nm - a.max_x_nm).max(a.min_x_nm - b.max_x_nm).max(0);
    let dy = (b.min_y_nm - a.max_y_nm).max(a.min_y_nm - b.max_y_nm).max(0);
    dx.max(dy)
}

#[inline]
pub(super) fn target_side(target: PointNm, anchor: BoundsNm) -> Side {
    let dl = (target.x_nm - anchor.min_x_nm).abs();
    let dr = (anchor.max_x_nm - target.x_nm).abs();
    let db = (target.y_nm - anchor.min_y_nm).abs();
    let dt = (anchor.max_y_nm - target.y_nm).abs();
    let m = dl.min(dr).min(db).min(dt);
    if m == dl {
        Side::Left
    } else if m == dr {
        Side::Right
    } else if m == db {
        Side::Bottom
    } else {
        Side::Top
    }
}

#[inline]
pub(super) fn side_normal(side: Side) -> (i64, i64) {
    match side {
        Side::Left => (-1, 0),
        Side::Right => (1, 0),
        Side::Bottom => (0, -1),
        Side::Top => (0, 1),
    }
}

/// Inner edge coordinate of `bounds` facing the anchor on `side`.
#[inline]
pub(super) fn inner_edge(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left => b.max_x_nm,
        Side::Right => b.min_x_nm,
        Side::Bottom => b.max_y_nm,
        Side::Top => b.min_y_nm,
    }
}

/// Outer edge coordinate of `bounds` facing away from the anchor on `side`.
#[inline]
pub(super) fn outer_edge(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left => b.min_x_nm,
        Side::Right => b.max_x_nm,
        Side::Bottom => b.min_y_nm,
        Side::Top => b.max_y_nm,
    }
}

/// Tangential center coordinate along `side` (X on Top/Bottom, Y on Left/Right).
#[inline]
pub(super) fn tan_center(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => (b.min_y_nm + b.max_y_nm) / 2,
        Side::Bottom | Side::Top => (b.min_x_nm + b.max_x_nm) / 2,
    }
}

/// Tangential width of `bounds` along `side`.
#[inline]
pub(super) fn tan_span(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => b.max_y_nm - b.min_y_nm,
        Side::Bottom | Side::Top => b.max_x_nm - b.min_x_nm,
    }
}

/// Normal depth of `bounds` perpendicular to `side`.
#[inline]
pub(super) fn normal_span(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => b.max_x_nm - b.min_x_nm,
        Side::Bottom | Side::Top => b.max_y_nm - b.min_y_nm,
    }
}

#[inline]
pub(super) fn tan_coord(p: PointNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => p.y_nm,
        Side::Bottom | Side::Top => p.x_nm,
    }
}

#[inline]
pub(super) fn norm_coord(p: PointNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => p.x_nm,
        Side::Bottom | Side::Top => p.y_nm,
    }
}

pub(super) fn build_chain_meta(req: &RelaxedRequest) -> (Vec<ChainInfo>, Vec<Option<MemberChainPos>>) {
    let n = req.parts.len();
    let mut chains = Vec::new();
    let mut member_chain = vec![None; n];

    for chain_ids in &req.chains {
        let mut members = Vec::new();
        for id in chain_ids {
            if let Some(idx) = req.parts.iter().position(|p| &p.id == id) {
                if member_chain[idx].is_none() && !members.contains(&idx) {
                    members.push(idx);
                }
            }
        }
        if members.len() < 2 {
            continue;
        }
        let side = target_side(req.parts[members[0]].target, req.anchor);
        let anchor_mid = match side {
            Side::Left | Side::Right => (req.anchor.min_y_nm + req.anchor.max_y_nm) / 2,
            Side::Bottom | Side::Top => (req.anchor.min_x_nm + req.anchor.max_x_nm) / 2,
        };
        let t0 = tan_coord(req.parts[members[0]].target, side);
        let wing_dir = if t0 < anchor_mid { -1 } else { 1 };
        let cidx = chains.len();
        let len = members.len();
        for (pos, &idx) in members.iter().enumerate() {
            let is_feed_tip = pos + 1 == len && !req.parts[idx].is_cap;
            member_chain[idx] = Some(MemberChainPos {
                chain_idx: cidx,
                pos,
                len,
                prev_member: if pos > 0 { Some(members[pos - 1]) } else { None },
                is_feed_tip,
                wing_dir,
            });
        }
        chains.push(ChainInfo {
            members,
            side,
            wing_dir,
        });
    }

    // Split multiple banks on an edge about their feed pins. The pair
    // corridor between them need not be centred on the package.
    for side in [Side::Top, Side::Bottom, Side::Left, Side::Right] {
        let on_edge = |ch: &ChainInfo| ch.side == side && ch.members.len() >= 3;
        let target = |ch: &ChainInfo| tan_coord(req.parts[ch.members[0]].target, side);
        let mut pins = chains.iter().filter(|ch| on_edge(ch)).map(target);
        let Some(first) = pins.next() else { continue };
        let (lo, hi) = pins.fold((first, first), |(lo, hi), t| (lo.min(t), hi.max(t)));
        if lo == hi {
            continue;
        }
        for ch in chains.iter_mut().filter(|ch| on_edge(ch)) {
            ch.wing_dir = if target(ch) <= (lo + hi) / 2 { -1 } else { 1 };
            for &idx in &ch.members {
                member_chain[idx].as_mut().unwrap().wing_dir = ch.wing_dir;
            }
        }
    }
    (chains, member_chain)
}

/// Orient a 3+ inline wing's outermost series feed resistor tangentially along `wing_dir`:
/// its filter-net `pin` points inward (`-wing_dir`) toward the last bulk cap, while its
/// supply-rail `other_pin` points straight outward (`+wing_dir`) away from the bank!
pub(super) fn preferred_wing_feed_turn(part: &RelaxedPart, side: Side, wing_dir: i64) -> i32 {
    let (tx, ty) = match side {
        Side::Bottom | Side::Top => (wing_dir, 0i64),
        Side::Left | Side::Right => (0i64, wing_dir),
    };
    let turns = allowed_turns(part);
    let mut best_turn = turns[0];
    let mut best_score = i64::MAX;
    let ref_other = part.other_pin.unwrap_or(PointNm {
        x_nm: part.cx_nm,
        y_nm: part.cy_nm,
    });
    for &t in turns {
        let p = move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, t);
        let q = move_point(ref_other, part.cx_nm, part.cy_nm, 0, 0, t);
        let vx = p.x_nm - q.x_nm;
        let vy = p.y_nm - q.y_nm;
        // Want `pin - other_pin` pointing inward `-wing_dir` (negative dot with `(tx, ty)`)
        let along_wing = vx * tx + vy * ty;
        let cross_wing = (vx * ty - vy * tx).abs();
        let score = along_wing + cross_wing * 8;
        if score < best_score {
            best_score = score;
            best_turn = t;
        }
    }
    best_turn
}

/// Place `part` (at `turn`) so its signal `pin` aligns cleanly onto `desired_pin_norm`
/// with tangential center at `desired_tan_center`.
pub(super) fn place_pin_on_bus(
    part: &RelaxedPart,
    turn: i32,
    side: Side,
    desired_pin_norm: i64,
    desired_tan_center: i64,
    grid: i64,
) -> (i64, i64, BoundsNm, PointNm) {
    let rot_box = move_box(part.bounds, part.cx_nm, part.cy_nm, 0, 0, turn);
    let rot_pin = move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, turn);
    let (dx, dy) = match side {
        Side::Left | Side::Right => {
            let dx = snap_grid(desired_pin_norm - rot_pin.x_nm, grid);
            let cur_cy = (rot_box.min_y_nm + rot_box.max_y_nm) / 2;
            let dy = snap_grid(desired_tan_center - cur_cy, grid);
            (dx, dy)
        }
        Side::Bottom | Side::Top => {
            let cur_cx = (rot_box.min_x_nm + rot_box.max_x_nm) / 2;
            let dx = snap_grid(desired_tan_center - cur_cx, grid);
            let dy = snap_grid(desired_pin_norm - rot_pin.y_nm, grid);
            (dx, dy)
        }
    };
    let bounds = move_box(part.bounds, part.cx_nm, part.cy_nm, dx, dy, turn);
    let pin = move_point(part.pin, part.cx_nm, part.cy_nm, dx, dy, turn);
    (dx, dy, bounds, pin)
}

/// Both `can_turn` and `can_turn_180` (MLCC `canTurnCap`) allow 90/180/270 CCW turns, matching TS `pose.ts`.
pub(super) fn allowed_turns(part: &RelaxedPart) -> &'static [i32] {
    if part.can_turn || part.can_turn_180 {
        &[0, 90, 180, 270]
    } else {
        &[0]
    }
}

/// Choose the exact rotation that aligns the component's pin axis PERPENDICULAR to `side`
/// with `pin` facing the anchor (`-nx, -ny`), matching TS `pose.ts::facingTurn`.
pub(super) fn preferred_facing_turn(part: &RelaxedPart, side: Side) -> i32 {
    let (nx, ny) = side_normal(side);
    let turns = allowed_turns(part);
    let mut best_turn = turns[0];
    let mut best_score = i64::MAX;

    let ref_other = part.other_pin.unwrap_or(PointNm {
        x_nm: part.cx_nm,
        y_nm: part.cy_nm,
    });

    for &t in turns {
        let p = move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, t);
        let q = move_point(ref_other, part.cx_nm, part.cy_nm, 0, 0, t);
        let vx = p.x_nm - q.x_nm;
        let vy = p.y_nm - q.y_nm;

        // Parallel component along outward normal: want negative (pin facing inward `-nx, -ny`)
        let along_normal = vx * nx + vy * ny;
        // Tangential component: want 0 (strictly perpendicular to the IC edge!)
        let along_tan = (vx * ny - vy * nx).abs();

        // Heavily penalize any sideways orientation (`along_tan > 0`)
        let score = along_normal + along_tan * 8;
        if score < best_score {
            best_score = score;
            best_turn = t;
        }
    }
    best_turn
}

/// Check if a rotated part's pin axis is perpendicular to `side` (vertical on Top/Bottom, horizontal on Left/Right).
pub(super) fn is_perpendicular_axis(part: &RelaxedPart, turn: i32, side: Side) -> bool {
    let ref_other = part.other_pin.unwrap_or(PointNm {
        x_nm: part.cx_nm,
        y_nm: part.cy_nm,
    });
    let p = move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, turn);
    let q = move_point(ref_other, part.cx_nm, part.cy_nm, 0, 0, turn);
    let dx = (p.x_nm - q.x_nm).abs();
    let dy = (p.y_nm - q.y_nm).abs();
    match side {
        Side::Bottom | Side::Top => dy >= dx,
        Side::Left | Side::Right => dx >= dy,
    }
}

#[inline]
pub(super) fn snap_grid(v: i64, grid: i64) -> i64 {
    let r = v.rem_euclid(grid);
    if r * 2 >= grid {
        v - r + grid
    } else {
        v - r
    }
}

/// Snap displacement away from the anchor so inner edge never encroaches past `target_inner_edge`.
#[inline]
fn snap_delta_away(delta: i64, grid: i64, outward_sign: i64) -> i64 {
    let r = delta.rem_euclid(grid);
    if r == 0 {
        return delta;
    }
    if outward_sign > 0 {
        delta - r + grid // ceil to grid
    } else {
        delta - r // floor to grid
    }
}

/// Compute exact `(dx, dy)` placing `part` (at `turn`) flush against `row_inner_edge` with tangential pin/center at `tan_target`.
pub(super) fn place_on_row(
    part: &RelaxedPart,
    turn: i32,
    side: Side,
    row_inner_edge: i64,
    desired_tan_center: i64,
    grid: i64,
) -> (i64, i64, BoundsNm, PointNm) {
    let rot = move_box(part.bounds, part.cx_nm, part.cy_nm, 0, 0, turn);
    let (dx, dy) = match side {
        Side::Left => {
            let dx = snap_delta_away(row_inner_edge - rot.max_x_nm, grid, -1);
            let cur_cy = (rot.min_y_nm + rot.max_y_nm) / 2;
            let dy = snap_grid(desired_tan_center - cur_cy, grid);
            (dx, dy)
        }
        Side::Right => {
            let dx = snap_delta_away(row_inner_edge - rot.min_x_nm, grid, 1);
            let cur_cy = (rot.min_y_nm + rot.max_y_nm) / 2;
            let dy = snap_grid(desired_tan_center - cur_cy, grid);
            (dx, dy)
        }
        Side::Bottom => {
            let cur_cx = (rot.min_x_nm + rot.max_x_nm) / 2;
            let dx = snap_grid(desired_tan_center - cur_cx, grid);
            let dy = snap_delta_away(row_inner_edge - rot.max_y_nm, grid, -1);
            (dx, dy)
        }
        Side::Top => {
            let cur_cx = (rot.min_x_nm + rot.max_x_nm) / 2;
            let dx = snap_grid(desired_tan_center - cur_cx, grid);
            let dy = snap_delta_away(row_inner_edge - rot.min_y_nm, grid, 1);
            (dx, dy)
        }
    };
    let bounds = move_box(part.bounds, part.cx_nm, part.cy_nm, dx, dy, turn);
    let pin = move_point(part.pin, part.cx_nm, part.cy_nm, dx, dy, turn);
    (dx, dy, bounds, pin)
}

/// Exit corridor check matching TS `placementQuality.ts` (1.5 mm escape straight off the anchor edge).
#[inline]
pub(super) fn blocks_exit_corridor(b: BoundsNm, exit: &ExitPin, anchor: BoundsNm, corridor_half_w: i64, reach: i64) -> bool {
    let ray = match exit.side {
        Side::Left => BoundsNm {
            min_x_nm: anchor.min_x_nm - reach,
            max_x_nm: anchor.min_x_nm,
            min_y_nm: exit.y_nm - corridor_half_w,
            max_y_nm: exit.y_nm + corridor_half_w,
        },
        Side::Right => BoundsNm {
            min_x_nm: anchor.max_x_nm,
            max_x_nm: anchor.max_x_nm + reach,
            min_y_nm: exit.y_nm - corridor_half_w,
            max_y_nm: exit.y_nm + corridor_half_w,
        },
        Side::Bottom => BoundsNm {
            min_x_nm: exit.x_nm - corridor_half_w,
            max_x_nm: exit.x_nm + corridor_half_w,
            min_y_nm: anchor.min_y_nm - reach,
            max_y_nm: anchor.min_y_nm,
        },
        Side::Top => BoundsNm {
            min_x_nm: exit.x_nm - corridor_half_w,
            max_x_nm: exit.x_nm + corridor_half_w,
            min_y_nm: anchor.max_y_nm,
            max_y_nm: anchor.max_y_nm + reach,
        },
    };
    !clear_box(b, ray, 0)
}

pub(super) struct Rng(u64);
impl Rng {
    pub(super) fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    #[inline]
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    #[inline]
    pub(super) fn next_usize(&mut self, bound: usize) -> usize {
        if bound <= 1 {
            0
        } else {
            (self.next_u64() as usize) % bound
        }
    }
    #[inline]
    pub(super) fn next_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }
}

pub(super) fn is_hard_legal(
    cand: BoundsNm,
    skip_idx: Option<usize>,
    skip_idx2: Option<usize>,
    states: &[PlacedState],
    req: &RelaxedRequest,
) -> bool {
    if !contains_box(req.usable, cand) {
        return false;
    }
    if !clear_box(req.anchor, cand, req.gap_nm) {
        return false;
    }
    for &obs in &req.obstacles {
        if !clear_box(obs, cand, req.gap_nm) {
            return false;
        }
    }
    for (i, st) in states.iter().enumerate() {
        if !st.placed || Some(i) == skip_idx || Some(i) == skip_idx2 {
            continue;
        }
        if !clear_box(st.bounds, cand, req.gap_nm) {
            return false;
        }
    }
    true
}

pub(super) fn within_reach(pin: PointNm, target: PointNm, max_reach_nm: i64) -> bool {
    let dx = (pin.x_nm - target.x_nm) as i128;
    let dy = (pin.y_nm - target.y_nm) as i128;
    let lim = max_reach_nm as i128;
    dx * dx + dy * dy <= lim * lim
}

pub(super) fn effective_reach_ok(
    idx: usize,
    pin: PointNm,
    states: &[PlacedState],
    member_chain: &[Option<MemberChainPos>],
    req: &RelaxedRequest,
) -> bool {
    let target = req.parts[idx].target;
    if let Some(mc) = member_chain[idx] {
        if mc.pos > 0 {
            let chain_limit = req.max_reach_nm.max(16_000_000);
            if !within_reach(pin, target, chain_limit) {
                return false;
            }
            if let Some(prev) = mc.prev_member {
                if states[prev].placed {
                    return within_reach(pin, states[prev].pin, 6_500_000);
                }
            }
            return true;
        }
    }
    within_reach(pin, target, req.max_reach_nm)
}

pub(super) fn build_pair_indices(req: &RelaxedRequest) -> (Vec<(usize, usize)>, Vec<Option<usize>>) {
    let mut pair_list = Vec::new();
    let mut partner = vec![None; req.parts.len()];
    for (id_a, id_b) in &req.pairs {
        let ia = req.parts.iter().position(|p| &p.id == id_a);
        let ib = req.parts.iter().position(|p| &p.id == id_b);
        if let (Some(a), Some(b)) = (ia, ib) {
            if a != b && partner[a].is_none() && partner[b].is_none() {
                partner[a] = Some(b);
                partner[b] = Some(a);
                pair_list.push((a, b));
            }
        }
    }
    (pair_list, partner)
}

// A two-pad part can block its own daisy-chain hop even when every
// other footprint is clear. Estimate the pad corridor from the pitch
// and package width (the placement request only has pad centres).
pub(super) fn blocks_own_hop(head: &PlacedState, tail: &PlacedState) -> bool {
    let Some(q) = head.other_pin else { return false };
    let dx = (head.pin.x_nm - q.x_nm).abs();
    let dy = (head.pin.y_nm - q.y_nm).abs();
    let width = if dx > dy {
        head.bounds.max_y_nm - head.bounds.min_y_nm
    } else {
        head.bounds.max_x_nm - head.bounds.min_x_nm
    };
    let r = (width / 2).min(dx.max(dy) / 2);
    r > 0
        && segment_intersects_box(
            head.pin,
            tail.pin,
            BoundsNm { min_x_nm: q.x_nm - r, max_x_nm: q.x_nm + r, min_y_nm: q.y_nm - r, max_y_nm: q.y_nm + r },
        )
}

/// Compute Row 0 baseline inner edge on `side`.
pub(super) fn row0_edge(anchor: BoundsNm, side: Side, row0_gap: i64) -> i64 {
    match side {
        Side::Left => anchor.min_x_nm - row0_gap,
        Side::Right => anchor.max_x_nm + row0_gap,
        Side::Bottom => anchor.min_y_nm - row0_gap,
        Side::Top => anchor.max_y_nm + row0_gap,
    }
}

/// Compute Row `r` (r >= 1) baseline inner edge given the outermost edge of existing parts on `side` in rings < r.
pub(super) fn next_row_edge(
    states: &[PlacedState],
    anchor: BoundsNm,
    side: Side,
    below_ring: u8,
    row0_gap: i64,
    row_channel_gap: i64,
) -> i64 {
    let mut outermost: Option<i64> = None;
    for st in states {
        if !st.placed || st.side != side || st.ring >= below_ring {
            continue;
        }
        let oe = outer_edge(st.bounds, side);
        outermost = Some(match outermost {
            None => oe,
            Some(cur) => match side {
                Side::Left | Side::Bottom => cur.min(oe),
                Side::Right | Side::Top => cur.max(oe),
            },
        });
    }
    match outermost {
        None => row0_edge(anchor, side, row0_gap),
        Some(oe) => match side {
            Side::Left | Side::Bottom => oe - row_channel_gap,
            Side::Right | Side::Top => oe + row_channel_gap,
        },
    }
}
