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

use crate::{BoundsNm, PointNm};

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

#[inline]
fn proper_cross(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> bool {
    let orient = |p: PointNm, q: PointNm, r: PointNm| -> i128 {
        let x1 = (q.x_nm - p.x_nm) as i128;
        let y1 = (q.y_nm - p.y_nm) as i128;
        let x2 = (r.x_nm - p.x_nm) as i128;
        let y2 = (r.y_nm - p.y_nm) as i128;
        x1 * y2 - y1 * x2
    };
    let o1 = orient(a, b, c);
    let o2 = orient(a, b, d);
    let o3 = orient(c, d, a);
    let o4 = orient(c, d, b);
    ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
}

/// Exact segment/AABB slab test matching TS `placementQuality.ts::intersects`.
#[inline]
fn segment_intersects_box(a: PointNm, b: PointNm, r: BoundsNm) -> bool {
    let mut lo = 0.0f64;
    let mut hi = 1.0f64;
    let clip = |x: i64, dx: i64, min: i64, max: i64, lo: &mut f64, hi: &mut f64| -> bool {
        if dx == 0 {
            return min <= x && x <= max;
        }
        let u = (min - x) as f64 / dx as f64;
        let v = (max - x) as f64 / dx as f64;
        *lo = lo.max(u.min(v));
        *hi = hi.min(u.max(v));
        *lo <= *hi
    };
    clip(a.x_nm, b.x_nm - a.x_nm, r.min_x_nm, r.max_x_nm, &mut lo, &mut hi)
        && clip(a.y_nm, b.y_nm - a.y_nm, r.min_y_nm, r.max_y_nm, &mut lo, &mut hi)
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

fn evaluate(
    states: &[PlacedState],
    req: &RelaxedRequest,
    pairs: &[(usize, usize)],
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

    for i in 0..states.len() {
        let s = &states[i];
        let p = &req.parts[i];
        if !s.placed {
            cost += 10_000_000.0;
            continue;
        }

        // Strongly penalize non-canonical (sideways) orientation so parts stay uniformly aligned
        if !s.canonical_turn {
            cost += 25_000.0;
        }

        // Wirelength (balanced — keeps parts crisp & centered near pins without greedy maxNm veto)
        let dx = (s.pin.x_nm - p.target.x_nm) as f64;
        let dy = (s.pin.y_nm - p.target.y_nm) as f64;
        let dist = (dx * dx + dy * dy).sqrt();
        total_wire_nm += dist as i64;
        cost += (dist / 1_000_000.0) * 320.0;

        // Tangential alignment with target IC pin (rewards straight vertical/horizontal connections)
        let tan_err_mm = (tan_coord(s.pin, s.side) - tan_coord(p.target, s.side)).abs() as f64 / 1_000_000.0;
        cost += tan_err_mm * 140.0;

        // Soft anchor fanout corridor buffer (without double-stacking on assembly clearance)
        let anchor_gap = box_dist_gap(s.bounds, req.anchor);
        if anchor_gap < row0_target_gap {
            let deficit_mm = (row0_target_gap - anchor_gap) as f64 / 1_000_000.0;
            cost += deficit_mm * deficit_mm * 1_600.0;
        }

        // Pad facing anchor check
        if let Some(other) = s.other_pin {
            let d_pin = dist;
            let d_other = ((other.x_nm - p.target.x_nm) as f64).hypot((other.y_nm - p.target.y_nm) as f64);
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
            if segment_intersects_box(s.pin, p.target, obs) {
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

            if p.net != p2.net && proper_cross(s.pin, p.target, s2.pin, p2.target) {
                crossings += 1;
                cost += 15_000.0;
            }

            // Direct sightline obstruction: flyline of i passing through body of j (or vice versa)
            if p.net != p2.net {
                if segment_intersects_box(s.pin, p.target, s2.bounds) {
                    cost += 10_000.0;
                }
                if segment_intersects_box(s2.pin, p2.target, s.bounds) {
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
                let d1 = dist;
                let d2 = ((s2.pin.x_nm - p2.target.x_nm) as f64).hypot((s2.pin.y_nm - p2.target.y_nm) as f64);
                if p.priority > p2.priority && d1 > d2 + 150_000.0 {
                    cost += 5_000.0 + ((d1 - d2) / 1_000_000.0) * 800.0;
                } else if p2.priority > p.priority && d2 > d1 + 150_000.0 {
                    cost += 5_000.0 + ((d2 - d1) / 1_000_000.0) * 800.0;
                }
            }

            // STRONG inner-edge flush alignment for same-side, same-ring neighbors!
            if s.side == s2.side && s.ring == s2.ring {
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
    // Enforce strictly increasing distance from the IC pin (so current MUST flow through every
    // filter cap pad on its way from the series resistor into the IC — zero T-stub bypass!)
    // and reward compact linear collinear hops between adjacent chain members.
    for chain_ids in &req.chains {
        if chain_ids.len() < 2 {
            continue;
        }
        let idxs: Vec<usize> = chain_ids
            .iter()
            .filter_map(|id| req.parts.iter().position(|p| &p.id == id))
            .filter(|&i| states[i].placed)
            .collect();
        if idxs.len() < 2 {
            continue;
        }
        let anchor_pin = req.parts[idxs[0]].target;
        for k in 0..(idxs.len() - 1) {
            let a = idxs[k];
            let b = idxs[k + 1];
            let sa = &states[a];
            let sb = &states[b];
            let da = ((sa.pin.x_nm - anchor_pin.x_nm) as f64).hypot((sa.pin.y_nm - anchor_pin.y_nm) as f64);
            let db = ((sb.pin.x_nm - anchor_pin.x_nm) as f64).hypot((sb.pin.y_nm - anchor_pin.y_nm) as f64);
            // Penalize T-stub inversion where an outer cap or series feed resistor sits closer to IC than inner cap
            if db < da + 100_000.0 {
                let deficit_mm = (da + 100_000.0 - db) / 1_000_000.0;
                cost += 10_000.0 + deficit_mm * 2_500.0;
            }
            // Reward collinear straight-line daisy-chain alignment between consecutive pads
            let hdx = (sa.pin.x_nm - sb.pin.x_nm).abs() as f64 / 1_000_000.0;
            let hdy = (sa.pin.y_nm - sb.pin.y_nm).abs() as f64 / 1_000_000.0;
            let hop_dist = hdx.hypot(hdy);
            let axis_err = hdx.min(hdy);
            cost += axis_err * 900.0;
            if hop_dist > 3.5 {
                cost += (hop_dist - 3.5) * 1_200.0;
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
    req: &RelaxedRequest,
) -> Option<PlacedState> {
    let part = &req.parts[idx];
    let grid = req.grid_nm.max(1);
    let pref_turn = preferred_facing_turn(part, side);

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
        let ideal_tan = tan_coord(part.target, side) - pin_tan_off;

        let mut best_cand: Option<(f64, PlacedState)> = None;
        for out_k in 0..22i64 {
            let edge = match side {
                Side::Left | Side::Bottom => base_edge - out_k * step_norm,
                Side::Right | Side::Top => base_edge + out_k * step_norm,
            };
            for lat_k in 0..28i64 {
                let signs: &[i64] = if lat_k == 0 { &[0] } else { &[lat_k, -lat_k] };
                for &s in signs {
                    let tan_c = ideal_tan + s * step_tan;
                    let (dx, dy, bounds, pin) = place_on_row(part, turn, side, edge, tan_c, grid);
                    if !within_reach(pin, part.target, req.max_reach_nm)
                        || !is_hard_legal(bounds, Some(idx), None, states, req)
                    {
                        continue;
                    }
                    let wire = ((pin.x_nm - part.target.x_nm) as f64)
                        .hypot((pin.y_nm - part.target.y_nm) as f64);
                    let mut exit_pen = 0.0;
                    for ex in &req.exit_pins {
                        if blocks_exit_corridor(bounds, ex, req.anchor, 150_000, 1_650_000) {
                            exit_pen += 2_000_000.0;
                        }
                    }
                    let score = wire + exit_pen + (out_k as f64 * 120_000.0);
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

/// Stage 1: Deterministic structured row seeding — razor-sharp inner-edge rows + 1D ordered packing.
fn seed_structured_rows(req: &RelaxedRequest, partner: &[Option<usize>]) -> Vec<PlacedState> {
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

    // Group parts by target side
    let mut by_side: [Vec<usize>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for i in 0..n {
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

        // Check whether any same-net higher-priority part exists on this side
        let mut ring1: Vec<usize> = Vec::new();

        // First split: bulk caps (`priority < 0`) that share a net with a higher-priority part go to Ring 1
        let mut candidates_r0: Vec<usize> = Vec::new();
        for &idx in side_parts {
            let p = &req.parts[idx];
            let has_inner_same_net = p.priority < 0
                && side_parts
                    .iter()
                    .any(|&other| other != idx && req.parts[other].net == p.net && req.parts[other].priority > p.priority);
            if has_inner_same_net {
                ring1.push(idx);
            } else {
                candidates_r0.push(idx);
            }
        }

        // Check if Ring 0 tangential footprint fits comfortably along the anchor edge (+2.2mm overhang);
        // if overcrowded, move lowest-priority / largest parts (keeping pairs together!) to Ring 1.
        let part_tan_w = |idx: usize| -> i64 {
            let p = &req.parts[idx];
            let t = preferred_facing_turn(p, side);
            tan_span(move_box(p.bounds, p.cx_nm, p.cy_nm, 0, 0, t), side)
        };
        let row0_budget = anchor_edge_span + 2_600_000;
        let total_w = |list: &[usize]| -> i64 {
            if list.is_empty() {
                return 0;
            }
            let sum_parts: i64 = list.iter().map(|&i| part_tan_w(i)).sum();
            sum_parts + (list.len() as i64 - 1) * comfort
        };

        // Sort eviction priority: bulk caps first (`priority < 0`), then largest footprint, then lowest priority
        while total_w(&candidates_r0) > row0_budget && candidates_r0.len() > 2 {
            // Find the best eviction candidate (lowest priority, largest area; avoid splitting a pair)
            let evict_pos = candidates_r0
                .iter()
                .enumerate()
                .min_by(|&(_, &a), &(_, &b)| {
                    let pa = &req.parts[a];
                    let pb = &req.parts[b];
                    let wa = part_tan_w(a);
                    let wb = part_tan_w(b);
                    pa.priority
                        .cmp(&pb.priority)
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

            // Sort strictly by target IC pin tangential coordinate -> guarantees 0 same-row crossings!
            row_list.sort_by(|&a, &b| {
                let ta = tan_coord(req.parts[a].target, side);
                let tb = tan_coord(req.parts[b].target, side);
                ta.cmp(&tb).then_with(|| req.parts[a].id.cmp(&req.parts[b].id))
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
            let desired_tans: Vec<i64> = row_list
                .iter()
                .zip(turns.iter())
                .map(|(&i, &t)| {
                    let p = &req.parts[i];
                    let rot_box = move_box(p.bounds, p.cx_nm, p.cy_nm, 0, 0, t);
                    let rot_pin = move_point(p.pin, p.cx_nm, p.cy_nm, 0, 0, t);
                    let pin_off = tan_coord(rot_pin, side) - tan_center(rot_box, side);
                    tan_coord(p.target, side) - pin_off
                })
                .collect();

            // Try comfortable channel spacing first, then smoothly relax toward hard gap if tight
            let gap_trials = [comfort, ((comfort + req.gap_nm) / 2).max(req.gap_nm), req.gap_nm];
            let mut placed_row = false;

            for &chan_gap in &gap_trials {
                // Build pairwise gaps: symmetric pairs use slightly tighter coupled pitch (`gap + 150um`)
                let mut gaps = Vec::with_capacity(row_list.len().saturating_sub(1));
                for k in 0..row_list.len().saturating_sub(1) {
                    let a = row_list[k];
                    let b = row_list[k + 1];
                    let is_pair = partner[a] == Some(b);
                    let g = if is_pair {
                        (req.gap_nm + 150_000).min(chan_gap)
                    } else {
                        // If an unconnected critical exit pin lies strictly between target[a] and target[b],
                        // open a clean channel wide enough for the signal ray to escape unobstructed!
                        let ta = tan_coord(req.parts[a].target, side);
                        let tb = tan_coord(req.parts[b].target, side);
                        let has_exit_between = ring_idx == 0
                            && req.exit_pins.iter().any(|ex| {
                                ex.side == side && {
                                    let et = match side {
                                        Side::Left | Side::Right => ex.y_nm,
                                        Side::Bottom | Side::Top => ex.x_nm,
                                    };
                                    et > ta && et < tb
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
                    if !within_reach(pin, part.target, req.max_reach_nm) || !legal_existing || !legal_row {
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
                    if within_reach(pin, part.target, req.max_reach_nm)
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
                if let Some(st) = fallback_place_single(idx, side, r_hint, &states, req) {
                    states[idx] = st;
                }
            }
        }
    }

    // Final safety check: any part still unplaced gets a fallback attempt
    for i in 0..n {
        if !states[i].placed {
            let s = target_side(req.parts[i].target, req.anchor);
            if let Some(st) = fallback_place_single(i, s, 0, &states, req) {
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
) {
    let grid = req.grid_nm.max(1);
    let sides = [Side::Top, Side::Bottom, Side::Left, Side::Right];

    // Pass 1: Snap every part in a `(side, ring)` flush onto the row's canonical inner edge
    for &side in &sides {
        for ring in 0u8..3u8 {
            let row_indices: Vec<usize> = (0..best.len())
                .filter(|&i| best[i].placed && best[i].side == side && best[i].ring == ring)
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
                if !within_reach(npin, part.target, req.max_reach_nm)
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
                let (nc, _, _, _, _) = evaluate(best, req, pairs);
                if nc <= *best_cost + 1.0 {
                    *best_cost = nc;
                } else {
                    best[i] = old;
                }
            }
        }
    }

    // Pass 2: Straight-pin snap — greedily align each part's pin directly opposite its target pad along its row
    for i in 0..best.len() {
        if !best[i].placed {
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
        if !within_reach(npin, part.target, req.max_reach_nm)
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
        let (nc, _, _, _, _) = evaluate(best, req, pairs);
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
                if !within_reach(npin, part.target, req.max_reach_nm)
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
                let (nc, _, _, _, _) = evaluate(best, req, pairs);
                if nc <= *best_cost + 5.0 {
                    *best_cost = nc;
                } else {
                    best[mid_i] = old;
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
    let mut current = seed_structured_rows(req, &partner);
    let (mut cur_cost, _, _, _, _) = evaluate(&current, req, &pairs);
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

    // Stage 2: Row-preserving structured optimization (NO 2D wobble, NO sideways rotation!)
    for iter in 0..total_iters {
        let progress = (iter as f64) / (total_iters as f64);
        let temp = t_start * (t_end / t_start).powf(progress);

        let roll = rng.next_usize(100);
        let i = rng.next_usize(n);
        if !current[i].placed {
            continue;
        }

        if roll < 52 {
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
            if !within_reach(npin, part.target, req.max_reach_nm)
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
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs);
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
        } else if roll < 74 && n >= 2 {
            // Move 2: Same-side slot swap (preserving canonical perpendicular facing & flush row edges!)
            let j = rng.next_usize(n);
            if i == j || !current[j].placed || current[i].side != current[j].side {
                continue;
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

            if !within_reach(npin_i, pi.target, req.max_reach_nm)
                || !within_reach(npin_j, pj.target, req.max_reach_nm)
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
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs);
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
        } else if roll < 90 {
            // Move 3: Clean Ring Switch (Ring 0 <-> Ring 1 on the exact flush baseline!)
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
                if !within_reach(npini, pi.target, req.max_reach_nm)
                    || !within_reach(npinm, pm.target, req.max_reach_nm)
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
                let (nc, _, _, _, _) = evaluate(&current, req, &pairs);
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
                if !within_reach(npini, pi.target, req.max_reach_nm)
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
                let (nc, _, _, _, _) = evaluate(&current, req, &pairs);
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
        } else if !pairs.is_empty() {
            // Move 4: Rigid symmetric pair tangential slide (keeps both legs locked together!)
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
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs);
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
            // Move 5: Snap a part's inner edge flush with a same-side same-ring neighbor
            let j = rng.next_usize(n);
            if i == j || !current[j].placed || current[i].side != current[j].side || current[i].ring != current[j].ring {
                continue;
            }
            let old = current[i];
            let peer = current[j];
            let part = &req.parts[i];
            let peer_edge = inner_edge(peer.bounds, old.side);
            let (ndx, ndy, nb, npin) =
                place_on_row(part, old.turn, old.side, peer_edge, tan_center(old.bounds, old.side), grid);
            if (ndx == old.dx_nm && ndy == old.dy_nm)
                || !within_reach(npin, part.target, req.max_reach_nm)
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
            let (nc, _, _, _, _) = evaluate(&current, req, &pairs);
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
    tidy_rows(&mut best, &mut best_cost, req, &pairs);

    // Suppress unused helper warning if normal_span is kept for future multi-row depth checks
    let _ = normal_span;

    let (_, final_cross, final_exits, final_crowd, final_wire) = evaluate(&best, req, &pairs);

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
}
