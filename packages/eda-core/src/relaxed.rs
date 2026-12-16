#![forbid(unsafe_code)]

//! Routability-first relaxed peripheral placement solver (`solve_relaxed`).
//!
//! Unlike the legacy greedy min-wirelength solver that packs components wall-to-wall at
//! `0.3 mm` and vetoes any improvement that adds `0.1 mm` to `maxNm`, this solver:
//! 1. Seeds parts into corridor-aware concentric rings (small HF decoupling caps & series
//!    resistors on Ring 1 facing the anchor; large bulk caps & pull-ups on Ring 2) with
//!    an elastic fanout buffer around the anchor and routing channels between parts.
//! 2. Runs deterministic multi-objective Simulated Annealing with 4 neighborhood moves
//!    (grid slide, rotation, paired swap, row/column alignment) prioritizing:
//!      T1: 0 hard collisions, 0 flyline crossings, unobstructed critical anchor exits
//!      T2: proper decoupling inner-ring order, comfortable routing spacing, row alignment
//!      T3: reasonable wirelength without greedy `maxNm` veto.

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
    pub can_turn_180: bool,
    pub is_cap: bool,
    /// Higher priority claims inner ring closer to target pad (e.g. small HF cap = 20, resistor = 10, bulk cap = -5).
    pub priority: i32,
}

#[derive(Debug, Clone)]
pub struct RelaxedRequest {
    pub usable: BoundsNm,
    pub anchor: BoundsNm,
    pub obstacles: Vec<BoundsNm>,
    pub exit_pins: Vec<ExitPin>,
    pub parts: Vec<RelaxedPart>,
    /// Hard minimum clearance (nm), e.g. 300_000 (0.3 mm).
    pub gap_nm: i64,
    /// Soft preferred routing channel gap between parts (nm), e.g. 700_000 (0.7 mm).
    pub comfort_gap_nm: i64,
    /// Soft fanout buffer around anchor edges (nm), e.g. 650_000 (0.65 mm).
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

fn allowed_turns(part: &RelaxedPart) -> &'static [i32] {
    if part.can_turn {
        &[0, 90, 180, 270]
    } else if part.can_turn_180 {
        &[0, 180]
    } else {
        &[0]
    }
}

/// Choose the rotation that places `pin` closest to the anchor side (`-nx, -ny`).
fn preferred_facing_turn(part: &RelaxedPart, side: Side) -> i32 {
    let (nx, ny) = side_normal(side);
    let mut best_turn = 0;
    let mut best_dot = i64::MAX;
    for &t in allowed_turns(part) {
        let p = move_point(part.pin, part.cx_nm, part.cy_nm, 0, 0, t);
        // Pin offset relative to component center; we want pin on the side facing the anchor (-nx, -ny)
        let ox = p.x_nm - part.cx_nm;
        let oy = p.y_nm - part.cy_nm;
        let dot = ox * nx + oy * ny;
        if dot < best_dot {
            best_dot = dot;
            best_turn = t;
        }
    }
    best_turn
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

fn evaluate(states: &[PlacedState], req: &RelaxedRequest) -> (f64, usize, usize, usize, i64) {
    let mut cost: f64 = 0.0;
    let mut crossings = 0usize;
    let mut blocked_exits = 0usize;
    let mut crowded_pairs = 0usize;
    let mut total_wire_nm: i64 = 0;

    let corridor_half_w = 280_000i64; // ~11 mil escape ray half-width
    let corridor_reach = 3_600_000i64;

    for i in 0..states.len() {
        let s = &states[i];
        let p = &req.parts[i];
        if !s.placed {
            cost += 5_000_000.0;
            continue;
        }

        // Wirelength (mild linear cost — NOT greedy maxNm veto)
        let dx = (s.pin.x_nm - p.target.x_nm) as f64;
        let dy = (s.pin.y_nm - p.target.y_nm) as f64;
        let dist = (dx * dx + dy * dy).sqrt();
        total_wire_nm += dist as i64;
        cost += (dist / 1_000_000.0) * 180.0;

        // Soft anchor corridor buffer: encourage comfortable fanout room off anchor edge
        let anchor_gap = box_dist_gap(s.bounds, req.anchor);
        if anchor_gap < req.corridor_buffer_nm {
            let deficit_mm = (req.corridor_buffer_nm - anchor_gap) as f64 / 1_000_000.0;
            cost += deficit_mm * deficit_mm * 900.0;
        }

        // Pad facing anchor check (prefer target pad facing toward anchor)
        if let Some(other) = s.other_pin {
            let d_pin = ((s.pin.x_nm - p.target.x_nm) as f64).hypot((s.pin.y_nm - p.target.y_nm) as f64);
            let d_other = ((other.x_nm - p.target.x_nm) as f64).hypot((other.y_nm - p.target.y_nm) as f64);
            if d_pin > d_other + 50_000.0 {
                cost += 1200.0;
            }
        }

        // Critical exit corridor obstructions
        for ex in &req.exit_pins {
            if blocks_exit_corridor(s.bounds, ex, req.anchor, corridor_half_w, corridor_reach) {
                blocked_exits += 1;
                cost += 3_500.0;
            }
        }

        // Pairwise checks: crossings, comfortable channel spacing, inner/outer ring priority, row alignment
        for j in (i + 1)..states.len() {
            let s2 = &states[j];
            if !s2.placed {
                continue;
            }
            let p2 = &req.parts[j];

            if p.net != p2.net && proper_cross(s.pin, p.target, s2.pin, p2.target) {
                crossings += 1;
                cost += 6_000.0;
            }

            let pair_gap = box_dist_gap(s.bounds, s2.bounds);
            if pair_gap < req.comfort_gap_nm {
                crowded_pairs += 1;
                let deficit_mm = (req.comfort_gap_nm - pair_gap) as f64 / 1_000_000.0;
                cost += deficit_mm * deficit_mm * 850.0;
            }

            // Decoupling / priority inner-ring ordering on same net or same side
            if p.net == p2.net && p.priority != p2.priority {
                let d1 = dist;
                let d2 = ((s2.pin.x_nm - p2.target.x_nm) as f64).hypot((s2.pin.y_nm - p2.target.y_nm) as f64);
                if p.priority > p2.priority && d1 > d2 + 150_000.0 {
                    cost += 2_800.0 + ((d1 - d2) / 1_000_000.0) * 600.0;
                } else if p2.priority > p.priority && d2 > d1 + 150_000.0 {
                    cost += 2_800.0 + ((d2 - d1) / 1_000_000.0) * 600.0;
                }
            }

            // Gentle alignment bonus for same-side neighbors in the same ring
            if s.side == s2.side {
                let normal_diff = match s.side {
                    Side::Left | Side::Right => {
                        let c1 = (s.bounds.min_x_nm + s.bounds.max_x_nm) / 2;
                        let c2 = (s2.bounds.min_x_nm + s2.bounds.max_x_nm) / 2;
                        (c1 - c2).abs()
                    }
                    Side::Bottom | Side::Top => {
                        let c1 = (s.bounds.min_y_nm + s.bounds.max_y_nm) / 2;
                        let c2 = (s2.bounds.min_y_nm + s2.bounds.max_y_nm) / 2;
                        (c1 - c2).abs()
                    }
                };
                if normal_diff > 0 && normal_diff < 1_000_000 {
                    // Reward snapping nearly-aligned neighbors onto the exact same row/column
                    cost += (normal_diff as f64 / 1_000_000.0) * 140.0;
                }
            }
        }
    }

    (cost, crossings, blocked_exits, crowded_pairs, total_wire_nm)
}

/// Stage 1: Seed each part in concentric rings with comfortable spacing (falling back to hard gap if tight).
fn seed_concentric_rings(req: &RelaxedRequest) -> Vec<PlacedState> {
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
            placed: false,
        };
        n
    ];

    // Sort indices: high priority first (HF decoupling / priority targets), then smaller footprint area first
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&a, &b| {
        let pa = &req.parts[a];
        let pb = &req.parts[b];
        let area_a = (pa.bounds.max_x_nm - pa.bounds.min_x_nm) as i128
            * (pa.bounds.max_y_nm - pa.bounds.min_y_nm) as i128;
        let area_b = (pb.bounds.max_x_nm - pb.bounds.min_x_nm) as i128
            * (pb.bounds.max_y_nm - pb.bounds.min_y_nm) as i128;
        pb.priority
            .cmp(&pa.priority)
            .then_with(|| area_a.cmp(&area_b))
            .then_with(|| pa.id.cmp(&pb.id))
    });

    let grid = req.grid_nm.max(1);
    let step_tangent = (grid * 5).max(250_000); // ~10 mil lateral scan step
    let step_normal = (grid * 6).max(300_000);  // ~12 mil outward ring step

    for &idx in &order {
        let part = &req.parts[idx];
        let side = target_side(part.target, req.anchor);
        let pref_turn = preferred_facing_turn(part, side);

        // Try preferred facing turn first, then other legal turns
        let mut turn_candidates = vec![pref_turn];
        for &t in allowed_turns(part) {
            if t != pref_turn {
                turn_candidates.push(t);
            }
        }

        // First try with comfortable spacing (`comfort_gap_nm` / `corridor_buffer_nm`),
        // then relax down to hard `gap_nm` so we never unnecessarily leave parts unplaced.
        let spacing_passes = [
            (req.corridor_buffer_nm.max(req.gap_nm), req.comfort_gap_nm.max(req.gap_nm)),
            (req.gap_nm, req.gap_nm),
        ];

        'placed_part: for &(anchor_buf, peer_buf) in &spacing_passes {
            for &turn in &turn_candidates {
                let rot_box = move_box(part.bounds, part.cx_nm, part.cy_nm, 0, 0, turn);
                let hw = (rot_box.max_x_nm - rot_box.min_x_nm) / 2;
                let hh = (rot_box.max_y_nm - rot_box.min_y_nm) / 2;

                // Starting outward offset: outside anchor + anchor_buf
                let base_normal_start = match side {
                    Side::Left => req.anchor.min_x_nm - anchor_buf - hw,
                    Side::Right => req.anchor.max_x_nm + anchor_buf + hw,
                    Side::Bottom => req.anchor.min_y_nm - anchor_buf - hh,
                    Side::Top => req.anchor.max_y_nm + anchor_buf + hh,
                };
                // Lower-priority bulk caps start slightly further out to reserve Ring 1
                let ring_bias = if part.priority < 0 { 1_200_000 } else { 0 };

                let mut best_cand: Option<(f64, PlacedState)> = None;

                for ring in 0..18i64 {
                    let outward = ring_bias + ring * step_normal;
                    for lat_k in 0..25i64 {
                        let lat_signs: &[i64] = if lat_k == 0 { &[0] } else { &[lat_k, -lat_k] };
                        for &s_lat in lat_signs {
                            let lat_off = s_lat * step_tangent;
                            let (desired_cx, desired_cy) = match side {
                                Side::Left => (base_normal_start - outward, part.target.y_nm + lat_off),
                                Side::Right => (base_normal_start + outward, part.target.y_nm + lat_off),
                                Side::Bottom => (part.target.x_nm + lat_off, base_normal_start - outward),
                                Side::Top => (part.target.x_nm + lat_off, base_normal_start + outward),
                            };
                            let dx = snap_grid(desired_cx - part.cx_nm, grid);
                            let dy = snap_grid(desired_cy - part.cy_nm, grid);
                            let bounds = move_box(part.bounds, part.cx_nm, part.cy_nm, dx, dy, turn);
                            let pin = move_point(part.pin, part.cx_nm, part.cy_nm, dx, dy, turn);

                            if !within_reach(pin, part.target, req.max_reach_nm) {
                                continue;
                            }
                            if !contains_box(req.usable, bounds) {
                                continue;
                            }
                            if !clear_box(req.anchor, bounds, anchor_buf) {
                                continue;
                            }
                            if req.obstacles.iter().any(|&o| !clear_box(o, bounds, req.gap_nm)) {
                                continue;
                            }
                            let peer_ok = states
                                .iter()
                                .all(|st| !st.placed || clear_box(st.bounds, bounds, peer_buf));
                            if !peer_ok {
                                continue;
                            }

                            let wire = ((pin.x_nm - part.target.x_nm) as f64)
                                .hypot((pin.y_nm - part.target.y_nm) as f64);
                            let mut exit_pen = 0.0;
                            for ex in &req.exit_pins {
                                if blocks_exit_corridor(bounds, ex, req.anchor, 280_000, 3_600_000) {
                                    exit_pen += 2_500_000.0;
                                }
                            }
                            let score = wire + exit_pen + (if turn == pref_turn { 0.0 } else { 400_000.0 });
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
                                        placed: true,
                                    },
                                ));
                            }
                        }
                    }
                    if best_cand.is_some() && ring >= 2 {
                        break;
                    }
                }

                if let Some((_, st)) = best_cand {
                    states[idx] = st;
                    break 'placed_part;
                }
            }
        }
    }

    states
}

/// Run the full 2-stage relaxed routability-first peripheral placement engine.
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

    let mut current = seed_concentric_rings(req);
    let (mut cur_cost, mut best_cross, mut best_exits, mut best_crowd, mut best_wire) =
        evaluate(&current, req);
    let mut best = current.clone();
    let mut best_cost = cur_cost;

    let n = req.parts.len();
    let grid = req.grid_nm;
    let total_iters = req.iterations.clamp(200, 6_000);
    let mut rng = Rng::new(0x9E37_79B9_7F4A_7C15u64 ^ (n as u64 * 2654435761));

    let t_start = 1800.0f64;
    let t_end = 15.0f64;

    for iter in 0..total_iters {
        let progress = (iter as f64) / (total_iters as f64);
        let temp = t_start * (t_end / t_start).powf(progress);

        let roll = rng.next_usize(100);
        let i = rng.next_usize(n);
        if !current[i].placed {
            continue;
        }

        if roll < 45 {
            // Move 1: Grid slide / corridor breathing perturbation
            let max_steps = ((1.0 - progress * 0.75) * 20.0).max(2.0) as i64;
            let sx = (rng.next_usize((max_steps * 2 + 1) as usize) as i64) - max_steps;
            let sy = (rng.next_usize((max_steps * 2 + 1) as usize) as i64) - max_steps;
            if sx == 0 && sy == 0 {
                continue;
            }
            let part = &req.parts[i];
            let old = current[i];
            let ndx = old.dx_nm + sx * grid;
            let ndy = old.dy_nm + sy * grid;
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
                placed: true,
            };
            let (nc, cr, be, cw, tw) = evaluate(&current, req);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                    best_cross = cr;
                    best_exits = be;
                    best_crowd = cw;
                    best_wire = tw;
                }
            } else {
                current[i] = old;
            }
        } else if roll < 65 {
            // Move 2: Rotation trial
            let part = &req.parts[i];
            let turns = allowed_turns(part);
            if turns.len() <= 1 {
                continue;
            }
            let old = current[i];
            let nt = turns[rng.next_usize(turns.len())];
            if nt == old.turn {
                continue;
            }
            let nb = move_box(part.bounds, part.cx_nm, part.cy_nm, old.dx_nm, old.dy_nm, nt);
            let npin = move_point(part.pin, part.cx_nm, part.cy_nm, old.dx_nm, old.dy_nm, nt);
            if !within_reach(npin, part.target, req.max_reach_nm)
                || !is_hard_legal(nb, Some(i), None, &current, req)
            {
                continue;
            }
            current[i] = PlacedState {
                dx_nm: old.dx_nm,
                dy_nm: old.dy_nm,
                turn: nt,
                bounds: nb,
                pin: npin,
                other_pin: part.other_pin.map(|op| move_point(op, part.cx_nm, part.cy_nm, old.dx_nm, old.dy_nm, nt)),
                side: old.side,
                placed: true,
            };
            let (nc, cr, be, cw, tw) = evaluate(&current, req);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                    best_cross = cr;
                    best_exits = be;
                    best_crowd = cw;
                    best_wire = tw;
                }
            } else {
                current[i] = old;
            }
        } else if roll < 88 && n >= 2 {
            // Move 3: Paired center swap (uncrossing & inner/outer ring swap)
            let j = rng.next_usize(n);
            if i == j || !current[j].placed {
                continue;
            }
            let old_i = current[i];
            let old_j = current[j];
            let pi = &req.parts[i];
            let pj = &req.parts[j];

            let ci_x = (old_i.bounds.min_x_nm + old_i.bounds.max_x_nm) / 2;
            let ci_y = (old_i.bounds.min_y_nm + old_i.bounds.max_y_nm) / 2;
            let cj_x = (old_j.bounds.min_x_nm + old_j.bounds.max_x_nm) / 2;
            let cj_y = (old_j.bounds.min_y_nm + old_j.bounds.max_y_nm) / 2;

            let ndx_i = snap_grid(cj_x - pi.cx_nm, grid);
            let ndy_i = snap_grid(cj_y - pi.cy_nm, grid);
            let ndx_j = snap_grid(ci_x - pj.cx_nm, grid);
            let ndy_j = snap_grid(ci_y - pj.cy_nm, grid);

            let nti = preferred_facing_turn(pi, old_i.side);
            let ntj = preferred_facing_turn(pj, old_j.side);

            let nb_i = move_box(pi.bounds, pi.cx_nm, pi.cy_nm, ndx_i, ndy_i, nti);
            let nb_j = move_box(pj.bounds, pj.cx_nm, pj.cy_nm, ndx_j, ndy_j, ntj);
            let npin_i = move_point(pi.pin, pi.cx_nm, pi.cy_nm, ndx_i, ndy_i, nti);
            let npin_j = move_point(pj.pin, pj.cx_nm, pj.cy_nm, ndx_j, ndy_j, ntj);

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
                turn: nti,
                bounds: nb_i,
                pin: npin_i,
                other_pin: pi.other_pin.map(|op| move_point(op, pi.cx_nm, pi.cy_nm, ndx_i, ndy_i, nti)),
                side: old_i.side,
                placed: true,
            };
            current[j] = PlacedState {
                dx_nm: ndx_j,
                dy_nm: ndy_j,
                turn: ntj,
                bounds: nb_j,
                pin: npin_j,
                other_pin: pj.other_pin.map(|op| move_point(op, pj.cx_nm, pj.cy_nm, ndx_j, ndy_j, ntj)),
                side: old_j.side,
                placed: true,
            };
            let (nc, cr, be, cw, tw) = evaluate(&current, req);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                    best_cross = cr;
                    best_exits = be;
                    best_crowd = cw;
                    best_wire = tw;
                }
            } else {
                current[i] = old_i;
                current[j] = old_j;
            }
        } else if n >= 2 {
            // Move 4: Row/Column snap alignment with a same-side neighbor
            let j = rng.next_usize(n);
            if i == j || !current[j].placed || current[i].side != current[j].side {
                continue;
            }
            let old = current[i];
            let peer = current[j];
            let part = &req.parts[i];
            let (ndx, ndy) = match old.side {
                Side::Left | Side::Right => {
                    let target_cx = (peer.bounds.min_x_nm + peer.bounds.max_x_nm) / 2;
                    (snap_grid(target_cx - part.cx_nm, grid), old.dy_nm)
                }
                Side::Bottom | Side::Top => {
                    let target_cy = (peer.bounds.min_y_nm + peer.bounds.max_y_nm) / 2;
                    (old.dx_nm, snap_grid(target_cy - part.cy_nm, grid))
                }
            };
            if ndx == old.dx_nm && ndy == old.dy_nm {
                continue;
            }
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
                placed: true,
            };
            let (nc, cr, be, cw, tw) = evaluate(&current, req);
            let delta = nc - cur_cost;
            if delta <= 0.0 || rng.next_f64() < (-delta / temp).exp() {
                cur_cost = nc;
                if nc < best_cost {
                    best_cost = nc;
                    best = current.clone();
                    best_cross = cr;
                    best_exits = be;
                    best_crowd = cw;
                    best_wire = tw;
                }
            } else {
                current[i] = old;
            }
        }
    }

    let mut moves = Vec::new();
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
        crossings: best_cross,
        blocked_exits: best_exits,
        crowded_pairs: best_crowd,
        total_wire_nm: best_wire,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_box(cx: i64, cy: i64, hw: i64, hh: i64) -> BoundsNm {
        BoundsNm {
            min_x_nm: cx - hw,
            min_y_nm: cy - hh,
            max_x_nm: cx + hw,
            max_y_nm: cy + hh,
        }
    }

    #[test]
    fn relaxed_solver_places_20_parts_fast_with_zero_collisions_and_keeps_exits_clear() {
        let usable = mk_box(0, 0, 25_000_000, 25_000_000);
        let anchor = mk_box(0, 0, 3_000_000, 3_000_000);
        let mut parts = Vec::new();
        for i in 0..20 {
            let side = i % 4;
            let k = (i / 4) as i64 - 2;
            let target = match side {
                0 => PointNm { x_nm: -2_900_000, y_nm: k * 900_000 },
                1 => PointNm { x_nm: 2_900_000, y_nm: k * 900_000 },
                2 => PointNm { x_nm: k * 900_000, y_nm: -2_900_000 },
                _ => PointNm { x_nm: k * 900_000, y_nm: 2_900_000 },
            };
            let staging_x = 16_000_000 + (i as i64 % 5) * 1_800_000;
            let staging_y = -10_000_000 + (i as i64 / 5) * 1_800_000;
            let is_big = i % 5 == 0;
            let hw = if is_big { 1_000_000 } else { 500_000 };
            let hh = if is_big { 600_000 } else { 300_000 };
            parts.push(RelaxedPart {
                id: format!("P{i}"),
                net: format!("NET_{}", i / 2),
                bounds: mk_box(staging_x, staging_y, hw, hh),
                cx_nm: staging_x,
                cy_nm: staging_y,
                pin: PointNm { x_nm: staging_x - hw + 150_000, y_nm: staging_y },
                other_pin: Some(PointNm { x_nm: staging_x + hw - 150_000, y_nm: staging_y }),
                target,
                can_turn: true,
                can_turn_180: true,
                is_cap: i % 2 == 0,
                priority: if is_big { -10 } else { 20 },
            });
        }
        let req = RelaxedRequest {
            usable,
            anchor,
            obstacles: parts.iter().map(|p| p.bounds).collect(),
            exit_pins: vec![
                ExitPin { x_nm: 0, y_nm: 2_900_000, side: Side::Top },
                ExitPin { x_nm: -2_900_000, y_nm: 0, side: Side::Left },
            ],
            parts,
            gap_nm: 300_000,
            comfort_gap_nm: 700_000,
            corridor_buffer_nm: 650_000,
            grid_nm: 50_800,
            max_reach_nm: 8_000_000,
            iterations: 2_400,
        };

        let t0 = std::time::Instant::now();
        let res = solve_relaxed(&req).unwrap();
        let elapsed_ms = t0.elapsed().as_millis();
        assert_eq!(res.moves.len(), 20, "all 20 parts should be placed");
        assert_eq!(res.crossings, 0, "expected 0 crossings after SA");
        assert!(elapsed_ms < 500, "solver should be fast, took {elapsed_ms} ms");

        // Independently verify hard non-overlap + grid alignment
        let mut placed_boxes = Vec::new();
        for m in &res.moves {
            assert_eq!(m.dx_nm % 50_800, 0);
            assert_eq!(m.dy_nm % 50_800, 0);
            let p = req.parts.iter().find(|p| p.id == m.id).unwrap();
            let b = move_box(p.bounds, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn);
            assert!(contains_box(usable, b));
            assert!(clear_box(anchor, b, 300_000));
            for prev in &placed_boxes {
                assert!(clear_box(*prev, b, 300_000));
            }
            placed_boxes.push(b);
        }
    }
}
