#![forbid(unsafe_code)]

//! Routability-first, engineer-neat peripheral placement solver (`solve_relaxed`).
//!
//! Combines the structural neatness of row-aligned PCB layout (perpendicular orientation,
//! razor-sharp inner-edge alignment, symmetric differential pair cohesion, monotonic
//! target-pin ordering) with breathable routing channels (`comfort_gap_nm`), unobstructed
//! critical exit corridors, and zero greedy `maxNm` veto:
//! 1. **Structured Row Seeding**: assigns each part its canonical perpendicular facing turn
//!    (vertical on Top/Bottom, horizontal on Left/Right), groups symmetric pairs, and packs
//!    Ring 0 / Ring 1 along shared inner-edge baselines using 1D ordered projection.
//! 2. **Row-Preserving Optimization**: runs fast deterministic optimization strictly over
//!    structured moves (1D tangential slide along the row baseline, same-row swap, clean
//!    Ring 0 <-> Ring 1 switch, rigid symmetric pair move) — NEVER 2D random wobble and
//!    NEVER random sideways rotation.
//! 3. **Deterministic Tidy Polish**: snaps every row's inner edges flush, centers unblocked
//!    parts directly over their target IC pads, and equalizes routing channel widths.

use crate::{proper_cross, segment_intersects_box, BoundsNm, PointNm};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Left = 0,
    Right = 1,
    Bottom = 2,
    Top = 3,
}

#[derive(Debug, Clone)]
pub struct ExitPin {
    pub x_nm: i64,
    pub y_nm: i64,
    pub side: Side,
}

#[derive(Debug, Clone)]
pub struct RelaxedPart {
    pub id: String,
    pub net: String,
    pub bounds: BoundsNm,
    pub cx_nm: i64,
    pub cy_nm: i64,
    pub pin: PointNm,
    pub other_pin: Option<PointNm>,
    pub target: PointNm,
    pub can_turn: bool,
    /// Legacy flag for MLCC caps with minor silkscreen offset — like `pose.ts` `canTurnCap`,
    /// these capacitors are legally rotatable by 90/180/270 degrees.
    pub can_turn_180: bool,
    pub is_cap: bool,
    /// Higher priority claims inner ring closer to target pad (e.g. small HF cap = 20, resistor = 10, bulk cap = -10).
    pub priority: i32,
}

#[derive(Debug, Clone)]
pub struct RelaxedRequest {
    pub usable: BoundsNm,
    pub anchor: BoundsNm,
    pub obstacles: Vec<BoundsNm>,
    pub exit_pins: Vec<ExitPin>,
    pub parts: Vec<RelaxedPart>,
    /// Optional symmetric/differential part pairs (indices or ids resolved via `pairs`).
    pub pairs: Vec<(String, String)>,
    /// Optional RC/LC power-filter daisy chains ordered from IC-nearest cap -> bulk caps -> outer feed resistor.
    pub chains: Vec<Vec<String>>,
    /// Hard minimum clearance (nm), e.g. 300_000 (0.3 mm).
    pub gap_nm: i64,
    /// Soft preferred routing channel gap between parts (nm), e.g. 550_000 (0.55 mm).
    pub comfort_gap_nm: i64,
    /// Soft fanout buffer around anchor edges (nm), e.g. 500_000 (0.50 mm, or 300_000 if assembly clearance exists).
    pub corridor_buffer_nm: i64,
    pub grid_nm: i64,
    pub max_reach_nm: i64,
    pub iterations: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelaxedMove {
    pub id: String,
    pub dx_nm: i64,
    pub dy_nm: i64,
    /// Rotation delta in degrees: 0, 90, 180, or 270 (CCW).
    pub turn: i32,
}

#[derive(Debug, Clone)]
pub struct RelaxedResult {
    pub moves: Vec<RelaxedMove>,
    pub crossings: usize,
    pub blocked_exits: usize,
    pub crowded_pairs: usize,
    pub total_wire_nm: i64,
}

#[derive(Debug, Clone, Copy)]
struct PlacedState {
    dx_nm: i64,
    dy_nm: i64,
    turn: i32,
    bounds: BoundsNm,
    pin: PointNm,
    other_pin: Option<PointNm>,
    side: Side,
    ring: u8,
    canonical_turn: bool,
    placed: bool,
}

#[inline]
fn clear_box(a: BoundsNm, b: BoundsNm, gap: i64) -> bool {
    a.max_x_nm + gap <= b.min_x_nm
        || b.max_x_nm + gap <= a.min_x_nm
        || a.max_y_nm + gap <= b.min_y_nm
        || b.max_y_nm + gap <= a.min_y_nm
}

#[inline]
fn contains_box(outer: BoundsNm, inner: BoundsNm) -> bool {
    outer.min_x_nm <= inner.min_x_nm
        && outer.min_y_nm <= inner.min_y_nm
        && outer.max_x_nm >= inner.max_x_nm
        && outer.max_y_nm >= inner.max_y_nm
}

/// Exact integer-nm CCW rotation around `(cx, cy)` followed by `(dx, dy)`, matching TS `pose.ts`.
#[inline]
fn move_point(p: PointNm, cx: i64, cy: i64, dx: i64, dy: i64, turn: i32) -> PointNm {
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
fn move_box(b: BoundsNm, cx: i64, cy: i64, dx: i64, dy: i64, turn: i32) -> BoundsNm {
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
fn box_dist_gap(a: BoundsNm, b: BoundsNm) -> i64 {
    let dx = (b.min_x_nm - a.max_x_nm).max(a.min_x_nm - b.max_x_nm).max(0);
    let dy = (b.min_y_nm - a.max_y_nm).max(a.min_y_nm - b.max_y_nm).max(0);
    dx.max(dy)
}

#[inline]
fn target_side(target: PointNm, anchor: BoundsNm) -> Side {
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
fn side_normal(side: Side) -> (i64, i64) {
    match side {
        Side::Left => (-1, 0),
        Side::Right => (1, 0),
        Side::Bottom => (0, -1),
        Side::Top => (0, 1),
    }
}

/// Inner edge coordinate of `bounds` facing the anchor on `side`.
#[inline]
fn inner_edge(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left => b.max_x_nm,
        Side::Right => b.min_x_nm,
        Side::Bottom => b.max_y_nm,
        Side::Top => b.min_y_nm,
    }
}

/// Outer edge coordinate of `bounds` facing away from the anchor on `side`.
#[inline]
fn outer_edge(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left => b.min_x_nm,
        Side::Right => b.max_x_nm,
        Side::Bottom => b.min_y_nm,
        Side::Top => b.max_y_nm,
    }
}

/// Tangential center coordinate along `side` (X on Top/Bottom, Y on Left/Right).
#[inline]
fn tan_center(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => (b.min_y_nm + b.max_y_nm) / 2,
        Side::Bottom | Side::Top => (b.min_x_nm + b.max_x_nm) / 2,
    }
}

/// Tangential width of `bounds` along `side`.
#[inline]
fn tan_span(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => b.max_y_nm - b.min_y_nm,
        Side::Bottom | Side::Top => b.max_x_nm - b.min_x_nm,
    }
}

/// Normal depth of `bounds` perpendicular to `side`.
#[inline]
fn normal_span(b: BoundsNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => b.max_x_nm - b.min_x_nm,
        Side::Bottom | Side::Top => b.max_y_nm - b.min_y_nm,
    }
}

#[inline]
fn tan_coord(p: PointNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => p.y_nm,
        Side::Bottom | Side::Top => p.x_nm,
    }
}

#[inline]
fn norm_coord(p: PointNm, side: Side) -> i64 {
    match side {
        Side::Left | Side::Right => p.x_nm,
        Side::Bottom | Side::Top => p.y_nm,
    }
}

#[derive(Debug, Clone)]
struct ChainInfo {
    members: Vec<usize>,
    side: Side,
    wing_dir: i64,
}

#[derive(Debug, Clone, Copy)]
struct MemberChainPos {
    chain_idx: usize,
    pos: usize,
    len: usize,
    prev_member: Option<usize>,
    is_feed_tip: bool,
    wing_dir: i64,
}

fn build_chain_meta(req: &RelaxedRequest) -> (Vec<ChainInfo>, Vec<Option<MemberChainPos>>) {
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
fn preferred_wing_feed_turn(part: &RelaxedPart, side: Side, wing_dir: i64) -> i32 {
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
fn place_pin_on_bus(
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
fn allowed_turns(part: &RelaxedPart) -> &'static [i32] {
    if part.can_turn || part.can_turn_180 {
        &[0, 90, 180, 270]
    } else {
        &[0]
    }
}

/// Choose the exact rotation that aligns the component's pin axis PERPENDICULAR to `side`
/// with `pin` facing the anchor (`-nx, -ny`), matching TS `pose.ts::facingTurn`.
fn preferred_facing_turn(part: &RelaxedPart, side: Side) -> i32 {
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
fn is_perpendicular_axis(part: &RelaxedPart, turn: i32, side: Side) -> bool {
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
fn snap_grid(v: i64, grid: i64) -> i64 {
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
fn place_on_row(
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
fn blocks_exit_corridor(b: BoundsNm, exit: &ExitPin, anchor: BoundsNm, corridor_half_w: i64, reach: i64) -> bool {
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

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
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
    fn next_usize(&mut self, bound: usize) -> usize {
        if bound <= 1 {
            0
        } else {
            (self.next_u64() as usize) % bound
        }
    }
    #[inline]
    fn next_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }
}

fn is_hard_legal(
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

fn within_reach(pin: PointNm, target: PointNm, max_reach_nm: i64) -> bool {
    let dx = (pin.x_nm - target.x_nm) as i128;
    let dy = (pin.y_nm - target.y_nm) as i128;
    let lim = max_reach_nm as i128;
    dx * dx + dy * dy <= lim * lim
}

fn effective_reach_ok(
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

fn build_pair_indices(req: &RelaxedRequest) -> (Vec<(usize, usize)>, Vec<Option<usize>>) {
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
fn blocks_own_hop(head: &PlacedState, tail: &PlacedState) -> bool {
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

fn evaluate(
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

/// 1D isotonic / spring projection for placing ordered parts cleanly along a row with uniform channels.
fn project_row_1d(desired: &[i64], spans: &[i64], gaps: &[i64]) -> Vec<i64> {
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

/// Compute Row 0 baseline inner edge on `side`.
fn row0_edge(anchor: BoundsNm, side: Side, row0_gap: i64) -> i64 {
    match side {
        Side::Left => anchor.min_x_nm - row0_gap,
        Side::Right => anchor.max_x_nm + row0_gap,
        Side::Bottom => anchor.min_y_nm - row0_gap,
        Side::Top => anchor.max_y_nm + row0_gap,
    }
}

/// Compute Row `r` (r >= 1) baseline inner edge given the outermost edge of existing parts on `side` in rings < r.
fn next_row_edge(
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
fn seed_structured_rows(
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

/// Stage 3: Deterministic Tidy Polish — flush inner edges, center-align straight pins, equalize gaps.
fn tidy_rows(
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
fn straighten_short_chains(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_rc_and_two_cap_banks_do_not_block_their_own_hops() {
        let rect = |x: i64, y: i64| BoundsNm { min_x_nm: -x, max_x_nm: x, min_y_nm: -y, max_y_nm: y };
        let part = |id: &str, net: &str, y_nm, w, h, pitch| {
            let is_cap = id.starts_with('C');
            RelaxedPart {
                id: id.into(),
                net: net.into(),
                bounds: rect(w, h),
                cx_nm: 0,
                cy_nm: 0,
                pin: PointNm { x_nm: pitch, y_nm: 0 },
                other_pin: Some(PointNm { x_nm: -pitch, y_nm: 0 }),
                target: PointNm { x_nm: 3_430_000, y_nm },
                can_turn: !is_cap,
                can_turn_180: is_cap,
                is_cap,
                priority: if id == "C96" || id == "C95" { 30 } else { -10 },
            }
        };
        let req = RelaxedRequest {
            usable: rect(20_000_000, 20_000_000),
            anchor: rect(4_780_000, 3_100_000),
            parts: vec![
                part("R29", "MCLK", -1_050_000, 1_461_000, 737_000, 753_000),
                part("C95", "A", 450_000, 1_517_000, 837_000, 700_000),
                part("C94", "A", 450_000, 2_040_000, 980_000, 1_000_000),
                part("C96", "B", 950_000, 1_517_000, 837_000, 700_000),
                part("R34", "B", 950_000, 1_461_000, 737_000, 753_000),
            ],
            chains: vec![vec!["C95".into(), "C94".into()], vec!["C96".into(), "R34".into()]],
            pairs: vec![],
            obstacles: vec![],
            exit_pins: vec![],
            grid_nm: 50_800,
            gap_nm: 300_000,
            comfort_gap_nm: 500_000,
            corridor_buffer_nm: 300_000,
            max_reach_nm: 8_000_000,
            iterations: 1000,
        };
        let result = solve_relaxed(&req).unwrap();
        assert_eq!(result.moves.len(), req.parts.len());
        let pads = |id: &str| {
            let p = req.parts.iter().find(|p| p.id == id).unwrap();
            let m = result.moves.iter().find(|m| m.id == id).unwrap();
            let moved = |q| move_point(q, 0, 0, m.dx_nm, m.dy_nm, m.turn);
            (moved(p.pin), moved(p.other_pin.unwrap()))
        };
        for (head, tail) in [("C95", "C94"), ("C96", "R34")] {
            let (p, g) = pads(head);
            let (q, r) = pads(tail);
            let mut exclusion = rect(650_000, 650_000);
            exclusion = move_box(exclusion, 0, 0, g.x_nm, g.y_nm, 0);
            assert!(!segment_intersects_box(p, q, exclusion), "{head}: {p:?} -> {q:?} near {g:?}");
            assert!(q.x_nm - p.x_nm > (q.y_nm - p.y_nm).abs(), "{head} {p:?} {q:?}");
            assert_eq!(p.x_nm, g.x_nm);
            assert!((p.y_nm - q.y_nm).abs() <= req.grid_nm, "{head} {p:?} {q:?}");
            if tail == "C94" {
                assert_eq!((g.y_nm - p.y_nm).signum(), (r.y_nm - q.y_nm).signum());
            }
        }
    }

    #[test]
    fn relaxed_solver_places_20_parts_fast_with_zero_collisions_and_neat_rows() {
        let usable = BoundsNm {
            min_x_nm: -20_000_000,
            min_y_nm: -20_000_000,
            max_x_nm: 20_000_000,
            max_y_nm: 20_000_000,
        };
        let anchor = BoundsNm {
            min_x_nm: -4_000_000,
            min_y_nm: -4_000_000,
            max_x_nm: 4_000_000,
            max_y_nm: 4_000_000,
        };
        let mut parts = Vec::new();
        for k in 0..20 {
            let side = k % 4;
            let offset = ((k / 4) as i64 - 2) * 1_200_000;
            let target = match side {
                0 => PointNm { x_nm: -4_000_000, y_nm: offset },
                1 => PointNm { x_nm: 4_000_000, y_nm: offset },
                2 => PointNm { x_nm: offset, y_nm: -4_000_000 },
                _ => PointNm { x_nm: offset, y_nm: 4_000_000 },
            };
            let cx = 12_000_000 + (k as i64) * 2_000_000;
            let cy = 12_000_000;
            let is_cap = k % 2 == 0;
            // All parts start horizontally (0 deg); Bottom/Top caps with can_turn_180 MUST rotate 90 deg vertical!
            parts.push(RelaxedPart {
                id: format!("P{k}"),
                net: format!("NET_{k}"),
                bounds: BoundsNm {
                    min_x_nm: cx - 700_000,
                    min_y_nm: cy - 400_000,
                    max_x_nm: cx + 700_000,
                    max_y_nm: cy + 400_000,
                },
                cx_nm: cx,
                cy_nm: cy,
                pin: PointNm { x_nm: cx - 450_000, y_nm: cy },
                other_pin: Some(PointNm { x_nm: cx + 450_000, y_nm: cy }),
                target,
                can_turn: !is_cap,
                can_turn_180: is_cap,
                is_cap,
                priority: if is_cap { 20 } else { 10 },
            });
        }
        let req = RelaxedRequest {
            usable,
            anchor,
            obstacles: Vec::new(),
            exit_pins: vec![ExitPin {
                x_nm: 4_000_000,
                y_nm: 600_000,
                side: Side::Right,
            }],
            parts,
            pairs: vec![("P2".to_string(), "P6".to_string())],
            chains: Vec::new(),
            gap_nm: 300_000,
            comfort_gap_nm: 550_000,
            corridor_buffer_nm: 500_000,
            grid_nm: 50_800,
            max_reach_nm: 8_000_000,
            iterations: 2000,
        };

        let res = solve_relaxed(&req).expect("solve_relaxed ok");
        assert_eq!(res.moves.len(), 20, "all 20 parts placed");
        assert_eq!(res.crossings, 0, "zero flyline crossings");

        // Verify zero collisions, perpendicular orientation on every side (including MLCC caps!),
        // and razor-sharp inner-edge flush alignment on Top & Bottom rows!
        let mut boxes = Vec::new();
        let mut bottom_top_edges = Vec::new();
        for m in &res.moves {
            let p = req.parts.iter().find(|p| p.id == m.id).unwrap();
            let b = move_box(p.bounds, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn);
            let s = target_side(p.target, anchor);
            assert!(
                is_perpendicular_axis(p, m.turn, s),
                "part {} on {:?} must stand perpendicular (turn={})",
                p.id,
                s,
                m.turn
            );
            assert!(contains_box(usable, b));
            assert!(clear_box(anchor, b, req.gap_nm));
            for &other in &boxes {
                assert!(clear_box(other, b, req.gap_nm), "zero collisions");
            }
            if s == Side::Bottom {
                bottom_top_edges.push(b.max_y_nm);
            }
            boxes.push(b);
        }
        let min_e = *bottom_top_edges.iter().min().unwrap();
        let max_e = *bottom_top_edges.iter().max().unwrap();
        assert!(
            max_e - min_e <= req.grid_nm,
            "all bottom Ring-0 parts must share a razor-sharp flush top edge: diff={} nm",
            max_e - min_e
        );
    }

    #[test]
    fn relaxed_solver_builds_inline_rc_wings_and_flanked_1r1c_without_inversion() {
        let usable = BoundsNm {
            min_x_nm: -25_000_000,
            min_y_nm: -25_000_000,
            max_x_nm: 25_000_000,
            max_y_nm: 25_000_000,
        };
        let anchor = BoundsNm {
            min_x_nm: -4_000_000,
            min_y_nm: -4_000_000,
            max_x_nm: 4_000_000,
            max_y_nm: 4_000_000,
        };
        let mk = |id: &str, net: &str, cx: i64, hw: i64, hh: i64, target: PointNm, is_cap: bool, priority: i32| RelaxedPart {
            id: id.to_string(),
            net: net.to_string(),
            bounds: BoundsNm {
                min_x_nm: cx - hw,
                min_y_nm: 14_000_000 - hh,
                max_x_nm: cx + hw,
                max_y_nm: 14_000_000 + hh,
            },
            cx_nm: cx,
            cy_nm: 14_000_000,
            pin: PointNm { x_nm: cx - (hw * 6 / 10), y_nm: 14_000_000 },
            other_pin: Some(PointNm { x_nm: cx + (hw * 6 / 10), y_nm: 14_000_000 }),
            target,
            can_turn: true,
            can_turn_180: is_cap,
            is_cap,
            priority,
        };

        // Locked center-bottom differential pair obstacle (simulates R22/R21 + bridge + exit corridor)
        let center_pair_obs = BoundsNm {
            min_x_nm: -1_400_000,
            min_y_nm: -12_000_000,
            max_x_nm: 1_400_000,
            max_y_nm: -4_300_000,
        };

        let parts = vec![
            // Top 1R+1C filters: R32+C89 (left of mid) & R33+C90 (right of mid)
            mk("C89", "$T1", -18_000_000, 600_000, 350_000, PointNm { x_nm: -1_000_000, y_nm: 4_000_000 }, true, 30),
            mk("R32", "$T1", -15_000_000, 800_000, 450_000, PointNm { x_nm: -1_000_000, y_nm: 4_000_000 }, false, -25),
            mk("C90", "$T2", -12_000_000, 600_000, 350_000, PointNm { x_nm: 500_000, y_nm: 4_000_000 }, true, 30),
            mk("R33", "$T2", -9_000_000, 800_000, 450_000, PointNm { x_nm: 500_000, y_nm: 4_000_000 }, false, -25),
            // Bottom-left 4-part RC wing: C85 -> C83 -> C84 -> R30
            mk("C85", "$2N45", -6_000_000, 700_000, 400_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, true, 30),
            mk("C83", "$2N45", -2_000_000, 1_500_000, 900_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, true, -10),
            mk("C84", "$2N45", 2_000_000, 1_500_000, 900_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, true, -10),
            mk("R30", "$2N45", 6_000_000, 800_000, 450_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, false, -25),
            // Bottom-right 4-part RC wing: C88 -> C86 -> C87 -> R31
            mk("C88", "$2N44", 9_000_000, 700_000, 400_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, true, 30),
            mk("C86", "$2N44", 12_000_000, 1_200_000, 750_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, true, -10),
            mk("C87", "$2N44", 15_500_000, 1_200_000, 750_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, true, -10),
            mk("R31", "$2N44", 19_000_000, 800_000, 450_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, false, -25),
        ];

        let req = RelaxedRequest {
            usable,
            anchor,
            obstacles: vec![center_pair_obs],
            exit_pins: Vec::new(),
            parts,
            pairs: Vec::new(),
            chains: vec![
                vec!["C89".into(), "R32".into()],
                vec!["C90".into(), "R33".into()],
                vec!["C85".into(), "C83".into(), "C84".into(), "R30".into()],
                vec!["C88".into(), "C86".into(), "C87".into(), "R31".into()],
            ],
            gap_nm: 300_000,
            comfort_gap_nm: 500_000,
            corridor_buffer_nm: 500_000,
            grid_nm: 50_800,
            max_reach_nm: 8_000_000,
            iterations: 1600,
        };

        let res = solve_relaxed(&req).expect("solve_relaxed ok");
        assert_eq!(res.moves.len(), 12, "all 12 parts including C84 and R30 must be placed!");

        let pin_of = |id: &str| -> PointNm {
            let p = req.parts.iter().find(|p| p.id == id).unwrap();
            let m = res.moves.iter().find(|m| m.id == id).unwrap();
            move_point(p.pin, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn)
        };
        let box_of = |id: &str| -> BoundsNm {
            let p = req.parts.iter().find(|p| p.id == id).unwrap();
            let m = res.moves.iter().find(|m| m.id == id).unwrap();
            move_box(p.bounds, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn)
        };

        // 1. Zero collision with center differential pair obstacle
        for id in ["C85", "C83", "C84", "R30", "C88", "C86", "C87", "R31"] {
            assert!(clear_box(box_of(id), center_pair_obs, req.gap_nm), "{id} must stay clear of center pair corridor");
        }

        // 2. Top 1R+1C: C89 closer to IC than R32, C90 closer than R33 (zero inversion!)
        let d_c89 = ((pin_of("C89").x_nm + 1_000_000) as f64).hypot((pin_of("C89").y_nm - 4_000_000) as f64);
        let d_r32 = ((pin_of("R32").x_nm + 1_000_000) as f64).hypot((pin_of("R32").y_nm - 4_000_000) as f64);
        assert!(d_c89 < d_r32, "C89 ({d_c89}) must sit closer to IC than R32 ({d_r32})");
        let d_c90 = ((pin_of("C90").x_nm - 500_000) as f64).hypot((pin_of("C90").y_nm - 4_000_000) as f64);
        let d_r33 = ((pin_of("R33").x_nm - 500_000) as f64).hypot((pin_of("R33").y_nm - 4_000_000) as f64);
        assert!(d_c90 < d_r33, "C90 ({d_c90}) must sit closer to IC than R33 ({d_r33})");

        // 3. Bottom-left inline wing: strictly monotone outward LEFT (`R30 < C84 < C83 < C85`) with bus-aligned signal pads!
        let (p_c85, p_c83, p_c84, p_r30) = (pin_of("C85"), pin_of("C83"), pin_of("C84"), pin_of("R30"));
        assert!(
            p_r30.x_nm < p_c84.x_nm && p_c84.x_nm < p_c83.x_nm && p_c83.x_nm < p_c85.x_nm,
            "left wing must flow strictly inline R30 < C84 < C83 < C85, got {:?}",
            (p_r30.x_nm, p_c84.x_nm, p_c83.x_nm, p_c85.x_nm)
        );
        assert!(
            (p_r30.y_nm - p_c85.y_nm).abs() <= 400_000 && (p_c84.y_nm - p_c85.y_nm).abs() <= 400_000,
            "left wing signal pads must align on a clean horizontal bus: y={:?}",
            (p_r30.y_nm, p_c84.y_nm, p_c83.y_nm, p_c85.y_nm)
        );

        // 4. Bottom-right inline wing: strictly monotone outward RIGHT (`C88 < C86 < C87 < R31`)!
        let (p_c88, p_c86, p_c87, p_r31) = (pin_of("C88"), pin_of("C86"), pin_of("C87"), pin_of("R31"));
        assert!(
            p_c88.x_nm < p_c86.x_nm && p_c86.x_nm < p_c87.x_nm && p_c87.x_nm < p_r31.x_nm,
            "right wing must flow strictly inline C88 < C86 < C87 < R31, got {:?}",
            (p_c88.x_nm, p_c86.x_nm, p_c87.x_nm, p_r31.x_nm)
        );

        // Both supply pins can lie to the left of the IC midpoint, with
        // the reserved differential bridge between them (CODER.3 / .6).
        let mut offset = req;
        offset.obstacles[0].min_x_nm = -2_517_000;
        offset.obstacles[0].max_x_nm = 517_000;
        for p in &mut offset.parts {
            if p.target.y_nm < 0 {
                p.target.x_nm = if p.target.x_nm < 0 { -1_750_000 } else { -250_000 };
            }
        }
        let (chains, membership) = build_chain_meta(&offset);
        let (_, partners) = build_pair_indices(&offset);
        let seeded = seed_structured_rows(&offset, &partners, &chains, &membership);
        for (chain, direction) in chains[2..].iter().zip([-1, 1]) {
            assert_eq!(chain.wing_dir, direction);
            for pair in chain.members.windows(2) {
                let (a, b) = (seeded[pair[0]], seeded[pair[1]]);
                assert!(a.placed && b.placed);
                assert!((b.pin.x_nm - a.pin.x_nm) * direction > 0);
                assert!((b.pin.y_nm - a.pin.y_nm).abs() <= 400_000);
            }
        }
    }
}
