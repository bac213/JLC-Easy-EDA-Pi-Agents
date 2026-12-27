//! Octilinear shortcuts in board coordinates. The voxel path has already
//! negotiated its space. Recheck each change against *all* materialized
//! copper, including later connections and earlier accepted shortcuts.
use super::{MaterializedTrack, MaterializedVia, Route3DRequest, RouteHint3D, VoxelGrid3D};
use crate::{proper_cross, segment_intersects_box, voxel3d::point_segment_strictly_within_dist_sq};
use crate::{BoundsNm, PointNm};
use std::collections::{HashMap, HashSet};

fn close(a: PointNm, b: PointNm, c: PointNm, d: PointNm, spacing: i64) -> bool {
    let r_sq = (spacing.max(0) as u128) * (spacing.max(0) as u128);
    let near = |p: PointNm, u: PointNm, v: PointNm| {
        point_segment_strictly_within_dist_sq(p.x_nm, p.y_nm, u.x_nm, u.y_nm, v.x_nm, v.y_nm, r_sq)
    };
    proper_cross(a, b, c, d) || near(a, c, d) || near(b, c, d) || near(c, a, b) || near(d, a, b)
}

struct Clearance<'a> {
    req: &'a Route3DRequest,
    layer: i32,
    net: &'a str,
    width_nm: i64,
    clearance_nm: i64,
    tracks: &'a [MaterializedTrack],
    vias: &'a [MaterializedVia],
}

impl Clearance<'_> {
    fn clear(&self, a: PointNm, b: PointNm) -> bool {
        let r = self.req;
        let radius = (self.width_nm + 1) / 2 + self.clearance_nm;
        let relevant = |l| l == self.layer || l == 0 || l == 12;
        let hits = |layer, net: &str, rect: BoundsNm| {
            relevant(layer)
                && net != self.net
                && segment_intersects_box(
                    a,
                    b,
                    BoundsNm {
                        min_x_nm: rect.min_x_nm - radius,
                        max_x_nm: rect.max_x_nm + radius,
                        min_y_nm: rect.min_y_nm - radius,
                        max_y_nm: rect.max_y_nm + radius,
                    },
                )
        };
        // Keep the same square exclusions as A*, even at diagonal corners.
        !r.pads.iter().any(|p| hits(p.layer, &p.net, p.bounds))
            && !r.obstacles.iter().any(|o| hits(o.layer, &o.net, o.bounds))
            && !r.hints.iter().any(|h| {
                matches!(h,
                RouteHint3D::Keepout { layer, bounds, allow_net }
                if relevant(*layer) && allow_net != self.net && segment_intersects_box(a,b,*bounds))
            })
            && !r.existing_lines.iter().any(|t| {
                relevant(t.layer)
                    && t.net != self.net
                    && close(a, b, t.a, t.b, radius + (t.width_nm + 1) / 2)
            })
            && !self.tracks.iter().any(|t| {
                t.layer == self.layer
                    && t.net != self.net
                    && close(a, b, t.a, t.b, radius + (t.width_nm + 1) / 2)
            })
            && !self.vias.iter().any(|v| {
                let p = PointNm {
                    x_nm: v.x_nm,
                    y_nm: v.y_nm,
                };
                v.net != self.net && close(a, b, p, p, radius + (v.diameter_nm + 1) / 2)
            })
    }
}

pub(super) fn sample_segment(a: PointNm, b: PointNm, step: i64, mut visit: impl FnMut(PointNm)) {
    let dx = b.x_nm - a.x_nm;
    let dy = b.y_nm - a.y_nm;
    let count = ((dx.abs().max(dy.abs()) + step - 1) / step).max(1);
    for i in 0..=count {
        visit(PointNm {
            x_nm: a.x_nm + dx * i / count,
            y_nm: a.y_nm + dy * i / count,
        });
    }
}

// Length of the straight run needed to reach the pad edge. Vias have
// no preferred escape direction.
fn pad_run(p: PointNm, q: PointNm, bounds: Option<BoundsNm>) -> i64 {
    let Some(b) = bounds else { return 0 };
    if q.x_nm > p.x_nm {
        b.max_x_nm - p.x_nm
    } else if q.x_nm < p.x_nm {
        p.x_nm - b.min_x_nm
    } else if q.y_nm > p.y_nm {
        b.max_y_nm - p.y_nm
    } else {
        p.y_nm - b.min_y_nm
    }
}

type Ends = [Option<BoundsNm>; 2];

const NECK_NM: i64 = 150_000;
const SMALL_JOG_NM: i64 = 100_000;
/// Crisp 45° corner chamfer cap (0.60 mm): removes 90° acid traps without slashing across corridors.
const CORNER_CHAMFER_MAX_NM: i64 = 600_000;
/// Short lane-change 45° jog cap (1.50 mm) allowed ONLY on dominant straight trunks (`long >= 3 * short`).
const LANE_JOG_MAX_NM: i64 = 1_500_000;

fn end_cost(p: PointNm, q: PointNm, adjacent: Option<&PointNm>, pad: Option<BoundsNm>) -> i64 {
    let Some(b) = pad else { return 0 };
    if p.x_nm != q.x_nm && p.y_nm != q.y_nm {
        return 60;
    }
    let len = (p.x_nm - q.x_nm).abs().max((p.y_nm - q.y_nm).abs());
    let edge = pad_run(p, q, pad);
    if len >= edge {
        // Leave a visible straight neck before the first 45-degree bend.
        return (NECK_NM - (len - edge)).max(0) / 10_000;
    }
    // Prefer absorbing a small grid correction inside the pad over
    // introducing two visible bends in the open channel.
    if len >= SMALL_JOG_NM
        && adjacent.is_some_and(|v| {
            v.x_nm >= b.min_x_nm
                && v.x_nm <= b.max_x_nm
                && v.y_nm >= b.min_y_nm
                && v.y_nm <= b.max_y_nm
                && (q.x_nm - v.x_nm).abs().max((q.y_nm - v.y_nm).abs()) < SMALL_JOG_NM
        })
    {
        -4
    } else {
        45
    }
}

/// True if any consecutive segment pair in `pts` forms an acute (< 90°) bend (acid trap).
fn has_internal_acute_bend(pts: &[PointNm]) -> bool {
    for w in pts.windows(3) {
        let v1x = i128::from(w[1].x_nm - w[0].x_nm);
        let v1y = i128::from(w[1].y_nm - w[0].y_nm);
        let v2x = i128::from(w[2].x_nm - w[1].x_nm);
        let v2y = i128::from(w[2].y_nm - w[1].y_nm);
        if v1x * v2x + v1y * v2y < 0 {
            return true;
        }
    }
    false
}

/// Outward direction vectors `(dx, dy)` of all other same-net, same-layer segments meeting `pt`.
fn other_incident_dirs(
    tracks: &[MaterializedTrack],
    skip_start: usize,
    skip_end: usize,
    net: &str,
    layer: i32,
    pt: PointNm,
) -> Vec<(i128, i128)> {
    let mut out = Vec::new();
    for (idx, t) in tracks.iter().enumerate() {
        if idx >= skip_start && idx < skip_end {
            continue;
        }
        if t.layer != layer || t.net != net {
            continue;
        }
        if t.a == pt && t.b != pt {
            out.push((i128::from(t.b.x_nm - pt.x_nm), i128::from(t.b.y_nm - pt.y_nm)));
        } else if t.b == pt && t.a != pt {
            out.push((i128::from(t.a.x_nm - pt.x_nm), i128::from(t.a.y_nm - pt.y_nm)));
        }
    }
    out
}

/// True if an outward ray `ray` from a junction vertex forms an acute (< 90°) Y-fork
/// with any other incident same-net segment ray `o` (`ray · o > 0`).
#[inline]
fn has_acute_junction_ray(ray: (i128, i128), others: &[(i128, i128)]) -> bool {
    others.iter().any(|&(ox, oy)| ray.0 * ox + ray.1 * oy > 0)
}

fn has_junction_or_bend_acute(
    pts: &[PointNm],
    start_others: &[(i128, i128)],
    end_others: &[(i128, i128)],
) -> bool {
    if pts.len() < 2 {
        return false;
    }
    if has_internal_acute_bend(pts) {
        return true;
    }
    let s_ray = (i128::from(pts[1].x_nm - pts[0].x_nm), i128::from(pts[1].y_nm - pts[0].y_nm));
    if !start_others.is_empty() && has_acute_junction_ray(s_ray, start_others) {
        return true;
    }
    let n = pts.len();
    let e_ray = (
        i128::from(pts[n - 2].x_nm - pts[n - 1].x_nm),
        i128::from(pts[n - 2].y_nm - pts[n - 1].y_nm),
    );
    if !end_others.is_empty() && has_acute_junction_ray(e_ray, end_others) {
        return true;
    }
    false
}

fn score(
    points: &[PointNm],
    grid: &VoxelGrid3D,
    z: usize,
    net: u16,
    ends: Ends,
    has_t_end: bool,
    start_others: &[(i128, i128)],
    end_others: &[(i128, i128)],
) -> i64 {
    let n = points.len();
    let mut cost = end_cost(points[0], points[1], points.get(2), ends[0])
        + end_cost(
            points[n - 1],
            points[n - 2],
            points.iter().rev().nth(2),
            ends[1],
        );
    if has_junction_or_bend_acute(points, start_others, end_others) {
        cost += 100_000;
    }
    let ortho_turn_pen = if has_t_end { 20 } else { 32 };
    let total_span_x = (points[n - 1].x_nm - points[0].x_nm).abs();
    let total_span_y = (points[n - 1].y_nm - points[0].y_nm).abs();
    let total_long = total_span_x.max(total_span_y);
    let total_short = total_span_x.min(total_span_y);
    let allow_short_lane_jog = total_short <= LANE_JOG_MAX_NM && total_long >= 3 * total_short;
    let pref_horiz = grid.preferred_axis_for_layer(z);
    let mut prev = None;
    for w in points.windows(2) {
        let dx = w[1].x_nm - w[0].x_nm;
        let dy = w[1].y_nm - w[0].y_nm;
        let diagonal = dx != 0 && dy != 0;
        let len = dx.abs().max(dy.abs());
        if let Some((px, py)) = prev {
            cost += if px * dx + py * dy > 0 { 8 } else { ortho_turn_pen };
        }
        prev = Some((dx.signum(), dy.signum()));
        let unit_cost: i64 = if diagonal {
            if len <= CORNER_CHAMFER_MAX_NM || (allow_short_lane_jog && len <= LANE_JOG_MAX_NM) {
                14
            } else {
                // High-impedance slash penalty matching A*: prevents smooth::polish from turning
                // clean H/V trunks back into long diagonal corridor-cutting slashes!
                if grid.layer_count() > 1 { 24 } else { 22 }
            }
        } else {
            let horiz = dy == 0;
            match pref_horiz {
                Some(ph) if horiz != ph => 12,
                _ => 10,
            }
        };
        cost += len * unit_cost / grid.grid_nm;
        let horiz = !diagonal && dy == 0;
        sample_segment(w[0], w[1], grid.grid_nm, |p| {
            let (x, y) = grid.world_to_cell_clamped(p.x_nm, p.y_nm);
            cost += i64::from(grid.preference_cost(z, x, y, net, diagonal));
            if !diagonal {
                cost += i64::from(grid.parallel_sliver_penalty(z, x, y, horiz));
            }
        });
    }
    cost
}

// Express the displacement as axis / diagonal / axis. Try several
// positions for the diagonal to respect the space at each pad exit.
fn shortcuts(a: PointNm, b: PointNm, ends: Ends, allow_ortho_l: bool, mut visit: impl FnMut(&[PointNm])) {
    let dx = b.x_nm - a.x_nm;
    let dy = b.y_nm - a.y_nm;
    let x = dx.abs();
    let y = dy.abs();
    if x == 0 || y == 0 {
        visit(&[a, b]);
        return;
    }
    // Hide sub-grid alignment corrections inside the landing pad.
    // Both terminal segments still start exactly on the pad axes.
    if x.min(y) < SMALL_JOG_NM && x != y {
        let run = (x - y).abs();
        let axis = |p: PointNm, dist: i64| PointNm {
            x_nm: p.x_nm + if x > y { dx.signum() * dist } else { 0 },
            y_nm: p.y_nm + if y > x { dy.signum() * dist } else { 0 },
        };
        let pad = pad_run(b, axis(b, -1), ends[1]);
        if pad >= 3 * x.min(y) && run > pad {
            visit(&[a, axis(a, run - pad / 3), axis(b, -pad / 3), b]);
        }
    }
    for horizontal in [true, false] {
        // Include the longest cut that leaves a straight neck at both
        // ends, even when the source and destination pads differ in size.
        let corner = if horizontal {
            PointNm {
                x_nm: b.x_nm,
                y_nm: a.y_nm,
            }
        } else {
            PointNm {
                x_nm: a.x_nm,
                y_nm: b.y_nm,
            }
        };
        let lead = pad_run(a, corner, ends[0]) + NECK_NM;
        let tail = pad_run(b, corner, ends[1]) + NECK_NM;
        let cut = if horizontal {
            (x - lead).min(y - tail)
        } else {
            (y - lead).min(x - tail)
        };
        let max_cut = x.min(y);
        let allow_short_lane_jog = max_cut <= LANE_JOG_MAX_NM && x.max(y) >= 3 * max_cut;
        // Always allow clean orthogonal L-turn alongside small 45° corner chamfers so H/V trunks
        // preserve rectangular corridors and via fields instead of greedy max-length diagonal slashes.
        let _ = allow_ortho_l;
        visit(&[a, corner, b]);
        let small_chamfers = [
            350_000,
            400_000,
            500_000,
            CORNER_CHAMFER_MAX_NM,
            cut.min(CORNER_CHAMFER_MAX_NM),
            max_cut.min(CORNER_CHAMFER_MAX_NM),
        ];
        for diag in small_chamfers {
            if diag <= 0 || diag > max_cut {
                continue;
            }
            let mut p = corner;
            if horizontal {
                p.x_nm -= dx.signum() * diag;
            } else {
                p.y_nm -= dy.signum() * diag;
            }
            let q = PointNm {
                x_nm: p.x_nm + dx.signum() * diag,
                y_nm: p.y_nm + dy.signum() * diag,
            };
            visit(&[a, p, q, b]);
        }
        if allow_short_lane_jog {
            for diag in [cut, max_cut] {
                if diag <= CORNER_CHAMFER_MAX_NM || diag > max_cut {
                    continue;
                }
                let mut p = corner;
                if horizontal {
                    p.x_nm -= dx.signum() * diag;
                } else {
                    p.y_nm -= dy.signum() * diag;
                }
                let q = PointNm {
                    x_nm: p.x_nm + dx.signum() * diag,
                    y_nm: p.y_nm + dy.signum() * diag,
                };
                visit(&[a, p, q, b]);
            }
        }
    }
    // Also consider leaving and entering along parallel axes ONLY for short lane-change jogs
    // (small parallel-rail offsets `<= 1.5 mm` along a `>= 3:1` straight trunk).
    let max_cut = x.min(y);
    if x != y && max_cut <= LANE_JOG_MAX_NM && x.max(y) >= 3 * max_cut {
        for k in [2, 1, 3] {
            let mut p = a;
            let mut q = b;
            let extra = (x - y).abs();
            let lead = extra * k / 4;
            if x > y {
                p.x_nm += lead * dx.signum();
                q.x_nm -= (extra - lead) * dx.signum();
            } else {
                p.y_nm += lead * dy.signum();
                q.y_nm -= (extra - lead) * dy.signum();
            }
            visit(&[a, p, q, b]);
        }
    }
}

pub(super) fn polish(
    req: &Route3DRequest,
    grid: &VoxelGrid3D,
    ids: &HashMap<String, u16>,
    pinned_junctions: &HashSet<(u16, i32, PointNm)>,
    tracks: &mut Vec<MaterializedTrack>,
    vias: &[MaterializedVia],
) {
    let mut start = 0;
    while start < tracks.len() {
        let first = &tracks[start];
        let first_net_id = ids[&first.net];
        let mut end = start + 1;
        while end < tracks.len()
            && tracks[end].conn_id == first.conn_id
            && tracks[end].layer == first.layer
            && tracks[end].width_nm == first.width_nm
            && tracks[end].a == tracks[end - 1].b
            && !pinned_junctions.contains(&(first_net_id, first.layer, tracks[end].a))
        {
            end += 1;
        }
        // Never shortcut across a via or override an explicit preferred corridor.
        if req
            .hints
            .iter()
            .any(|h| matches!(h, RouteHint3D::Corridor { net, .. } if net == &first.net))
        {
            start = end;
            continue;
        }
        let Some(conn) = req.connections.iter().find(|c| c.id == first.conn_id) else {
            start = end;
            continue;
        };
        let check = Clearance {
            req,
            layer: first.layer,
            net: &first.net,
            width_nm: first.width_nm,
            clearance_nm: conn.effective_clearance_nm(req.clearance_nm),
            tracks,
            vias,
        };
        let z = grid.layer_index(first.layer).unwrap();
        let net = first_net_id;
        let mut pts = vec![first.a];
        pts.extend(tracks[start..end].iter().map(|t| t.b));
        let start_pinned = pinned_junctions.contains(&(net, first.layer, pts[0]));
        let end_pinned = pinned_junctions.contains(&(net, first.layer, *pts.last().unwrap()));
        let ends = [
            (!start_pinned && pts[0] == conn.from_pt).then_some(conn.from_bounds),
            (!end_pinned && pts.last() == Some(&conn.to_pt)).then_some(conn.to_bounds),
        ];
        let has_t_end = start_pinned || end_pinned;
        let start_others = other_incident_dirs(tracks, start, end, &first.net, first.layer, pts[0]);
        let end_others =
            other_incident_dirs(tracks, start, end, &first.net, first.layer, *pts.last().unwrap());
        let orig_acute = has_junction_or_bend_acute(&pts, &start_others, &end_others);
        let mut best = score(&pts, grid, z, net, ends, has_t_end, &start_others, &end_others);
        // Whole run first, then the two off-grid ends, then a local sliding-window pass over
        // interior corners so middle-of-trace 90° corners and tiny <=0.26mm micro-jogs
        // (e.g. `45° -> 0.15mm vert -> 90° horiz`) are cleanly chamfered or straightened too!
        let mut try_window = |pts: &mut Vec<PointNm>, best: &mut i64, lo: usize, hi: usize| -> bool {
            let last = pts.len() - 1;
            if lo >= hi || hi > last || pts[lo] == pts[hi] {
                return false;
            }
            let mut improved = None;
            let local = [
                if lo == 0 { ends[0] } else { None },
                if hi == last { ends[1] } else { None },
            ];
            let allow_ortho_l =
                has_t_end || !start_others.is_empty() || !end_others.is_empty();
            shortcuts(pts[lo], pts[hi], local, allow_ortho_l, |path| {
                let mut candidate = pts[..lo].to_vec();
                candidate.extend_from_slice(path);
                candidate.extend_from_slice(&pts[hi + 1..]);
                candidate.dedup();
                let candidate = super::simplify_collinear(&candidate);
                if candidate.len() < 2 || candidate.len() > pts.len().max(4) + 1 {
                    return;
                }
                // Never introduce an acute (< 90°) bend or Y-fork junction!
                let cand_acute = has_junction_or_bend_acute(&candidate, &start_others, &end_others);
                if cand_acute && !orig_acute {
                    return;
                }
                let cost = score(&candidate, grid, z, net, ends, has_t_end, &start_others, &end_others);
                if cost < *best && path.windows(2).all(|w| check.clear(w[0], w[1])) {
                    improved = Some(candidate);
                    *best = cost;
                }
            });
            if let Some(new) = improved {
                *pts = new;
                true
            } else {
                false
            }
        };

        for pass in 0..3 {
            let last = pts.len() - 1;
            let (lo, hi) = match pass {
                0 => (0, last),
                1 => (0, last.min(4)),
                _ => (last.saturating_sub(4), last),
            };
            if pass > 0 && last <= 4 {
                continue;
            }
            try_window(&mut pts, &mut best, lo, hi);
        }

        // Sliding-window interior gloss pass (bounded work): clean 90° sharp bends & <=0.26mm micro-jogs
        // anywhere along longer multi-bend polylines.
        let mut idx = 0usize;
        let mut gloss_guard = 0usize;
        while idx + 2 < pts.len() && gloss_guard < 32 {
            let mut changed = false;
            // Try 3-segment (4-vertex) window first to collapse `45° -> micro-stub -> 90°` in one clean miter
            if idx + 3 < pts.len() {
                let mid_seg = pts[idx + 1..=idx + 2]
                    .windows(2)
                    .next()
                    .map(|w| (w[1].x_nm - w[0].x_nm).abs().max((w[1].y_nm - w[0].y_nm).abs()))
                    .unwrap_or(i64::MAX);
                let has_sharp = pts[idx..=idx + 3].windows(3).any(|w| {
                    let v1x = i128::from(w[1].x_nm - w[0].x_nm);
                    let v1y = i128::from(w[1].y_nm - w[0].y_nm);
                    let v2x = i128::from(w[2].x_nm - w[1].x_nm);
                    let v2y = i128::from(w[2].y_nm - w[1].y_nm);
                    v1x * v2x + v1y * v2y == 0
                });
                if mid_seg <= 300_000 || has_sharp {
                    gloss_guard += 1;
                    changed = try_window(&mut pts, &mut best, idx, idx + 3);
                }
            }
            if !changed && idx + 2 < pts.len() {
                let v1x = i128::from(pts[idx + 1].x_nm - pts[idx].x_nm);
                let v1y = i128::from(pts[idx + 1].y_nm - pts[idx].y_nm);
                let v2x = i128::from(pts[idx + 2].x_nm - pts[idx + 1].x_nm);
                let v2y = i128::from(pts[idx + 2].y_nm - pts[idx + 1].y_nm);
                if v1x * v2x + v1y * v2y == 0 {
                    gloss_guard += 1;
                    changed = try_window(&mut pts, &mut best, idx, idx + 2);
                }
            }
            if !changed {
                idx += 1;
            }
        }
        let template = first.clone();
        let replacement = pts.windows(2).map(|w| MaterializedTrack {
            a: w[0],
            b: w[1],
            ..template.clone()
        });
        tracks.splice(start..end, replacement);
        start += pts.len() - 1;
    }
}
