//! Pure safe-Rust (`#![forbid(unsafe_code)]`, 0 external crates) exact 2x-nm swept-geometry
//! conflict witness engine, 8-round PathFinder negotiated congestion router, 16-byte offline
//! schedule table, and `congestion/v2` RLE heatmap codec.
//!
//! Implements V3 Constitution P1-2 (Paper 8 §4.1–4.3):
//! - Replaces false-positive `present_occ` halo overlap with exact 2x-integer-nm centerline
//!   swept clearance checks (`R_2 = w1 + w2 + 2*clearance`, zero half-nm rounding error).
//! - Guarantees order-invariant conflict counts (`A/B/B == B/B/A`), zero false penalty on legal
//!   parallel tracks, and 100% detection of diagonal X-crossings even with no shared grid cell.
//! - Computes per-cell overflow `o_k(u) = max_comp(|N_comp| - 1)` over connected conflict components.
//! - Runs bounded selective rip-up & reroute with reversible differential-pair group transactions,
//!   16-bucket 3-tier cost schedule (`[u8; 16]`), and verified hard-only snapshot delivery.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap};

use crate::{BoundsNm, PointNm};

/// Routed copper segment primitive with unique ID and net/group ownership.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracePrimitive {
    pub prim_id: u32,
    pub edge_id: String,
    pub group_id: String,
    pub net: String,
    pub layer: i32,
    pub width_nm: i64,
    pub a: PointNm,
    pub b: PointNm,
}

/// Routed via primitive spanning either explicit `layers` (exact EasyEDA Pro stackup support,
/// e.g. `[1, 15, 16, 2]`) or legacy `[layer_min..=layer_max]` when `layers` is empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViaPrimitive {
    pub prim_id: u32,
    pub edge_id: String,
    pub group_id: String,
    pub net: String,
    pub center: PointNm,
    pub diameter_nm: i64,
    pub layer_min: i32,
    pub layer_max: i32,
    pub layers: Vec<i32>,
}

/// Exact copper layer membership for a via (handles non-monotonic EasyEDA layer IDs like `[1, 15, 16, 2]`).
#[inline]
pub fn via_covers_layer(v: &ViaPrimitive, layer: i32) -> bool {
    if !v.layers.is_empty() {
        v.layers.contains(&layer)
    } else {
        layer >= v.layer_min && layer <= v.layer_max
    }
}

/// First shared copper layer between two vias (respecting explicit stackup lists).
#[inline]
pub fn vias_common_layer(v1: &ViaPrimitive, v2: &ViaPrimitive) -> Option<i32> {
    if !v1.layers.is_empty() {
        v1.layers.iter().copied().find(|&l| via_covers_layer(v2, l))
    } else if !v2.layers.is_empty() {
        v2.layers.iter().copied().find(|&l| via_covers_layer(v1, l))
    } else if v1.layer_max >= v2.layer_min && v2.layer_max >= v1.layer_min {
        Some(v1.layer_min.max(v2.layer_min))
    } else {
        None
    }
}

/// Exact physical conflict witness between two foreign-net primitives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictWitness {
    pub id: u32,
    pub layer: i32,
    pub edge_a: String,
    pub edge_b: String,
    pub group_a: String,
    pub group_b: String,
    pub net_a: String,
    pub net_b: String,
    pub prim_a: u32,
    pub prim_b: u32,
    pub point_nm: PointNm,
    pub actual_nm: i64,
    pub required_nm: i64,
}

/// Exact 2x-integer-nm squared distance test between point `p` and segment `[a, b]` (already doubled),
/// returning `(dist_sq_2x, closest_pt_2x)` using exact `i128` math without half-nm rounding.
fn point_seg_dist_sq_2x(p: (i128, i128), a: (i128, i128), b: (i128, i128)) -> (i128, (i128, i128)) {
    let abx = b.0 - a.0;
    let aby = b.1 - a.1;
    let apx = p.0 - a.0;
    let apy = p.1 - a.1;
    let len2 = abx * abx + aby * aby;
    if len2 == 0 {
        return (apx * apx + apy * apy, a);
    }
    let dot = apx * abx + apy * aby;
    if dot <= 0 {
        return (apx * apx + apy * apy, a);
    }
    if dot >= len2 {
        let bpx = p.0 - b.0;
        let bpy = p.1 - b.1;
        return (bpx * bpx + bpy * bpy, b);
    }
    // Exact perpendicular distance squared = cross^2 / len2 (floor, conservative for clearance violation!)
    let cross = abx * apy - aby * apx;
    let num = cross * cross;
    // Closest point rounded in 2x coordinates for witness reporting only
    let cx = a.0 + (abx * dot) / len2;
    let cy = a.1 + (aby * dot) / len2;
    (num / len2, (cx, cy))
}

#[inline]
fn orient_2x(a: (i128, i128), b: (i128, i128), c: (i128, i128)) -> i128 {
    (b.0 - a.0) * (c.1 - a.1) - (b.1 - a.1) * (c.0 - a.0)
}

fn on_seg_2x(a: (i128, i128), b: (i128, i128), p: (i128, i128)) -> bool {
    orient_2x(a, b, p) == 0
        && p.0 >= a.0.min(b.0)
        && p.0 <= a.0.max(b.0)
        && p.1 >= a.1.min(b.1)
        && p.1 <= a.1.max(b.1)
}

/// Exact check whether two segments intersect in 2x integer coordinates, returning an intersection point.
fn seg_intersect_2x(
    a: (i128, i128),
    b: (i128, i128),
    c: (i128, i128),
    d: (i128, i128),
) -> Option<(i128, i128)> {
    let o1 = orient_2x(a, b, c);
    let o2 = orient_2x(a, b, d);
    let o3 = orient_2x(c, d, a);
    let o4 = orient_2x(c, d, b);
    if ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)) {
        // Exact rational intersection point rounded to 2x nm
        let denom = (a.0 - b.0) * (c.1 - d.1) - (a.1 - b.1) * (c.0 - d.0);
        if denom != 0 {
            let det1 = a.0 * b.1 - a.1 * b.0;
            let det2 = c.0 * d.1 - c.1 * d.0;
            let ix = (det1 * (c.0 - d.0) - (a.0 - b.0) * det2) / denom;
            let iy = (det1 * (c.1 - d.1) - (a.1 - b.1) * det2) / denom;
            return Some((ix, iy));
        }
        return Some(((a.0 + b.0) / 2, (a.1 + b.1) / 2));
    }
    if o1 == 0 && on_seg_2x(a, b, c) {
        return Some(c);
    }
    if o2 == 0 && on_seg_2x(a, b, d) {
        return Some(d);
    }
    if o3 == 0 && on_seg_2x(c, d, a) {
        return Some(a);
    }
    if o4 == 0 && on_seg_2x(c, d, b) {
        return Some(b);
    }
    None
}

/// Exact 2x-integer-nm centerline swept clearance check between two trace segments on the same layer.
/// Returns `Some((midpoint_nm, actual_center_dist_nm, required_center_dist_nm))` iff the two foreign
/// tracks violate clearance `actual < (w1 + w2)/2 + clearance_nm` (equivalently `2*actual < w1 + w2 + 2*clearance_nm`).
/// Exact boundary (`actual == (w1+w2)/2 + clearance_nm`) is legal when `clearance_nm > 0`;
/// zero clearance still rejects exact crossing (`dist == 0`).
pub fn check_segment_pair_violation_2x(
    s1: &TracePrimitive,
    s2: &TracePrimitive,
    clearance_nm: i64,
) -> Option<(PointNm, i64, i64)> {
    if s1.layer != s2.layer || s1.net == s2.net {
        return None;
    }
    // 2x coordinates eliminate all half-nanometre rounding errors!
    let a = (i128::from(s1.a.x_nm) * 2, i128::from(s1.a.y_nm) * 2);
    let b = (i128::from(s1.b.x_nm) * 2, i128::from(s1.b.y_nm) * 2);
    let c = (i128::from(s2.a.x_nm) * 2, i128::from(s2.a.y_nm) * 2);
    let d = (i128::from(s2.b.x_nm) * 2, i128::from(s2.b.y_nm) * 2);

    let req_2x = i128::from(s1.width_nm) + i128::from(s2.width_nm) + 2 * i128::from(clearance_nm.max(0));
    let req_nm = ((req_2x + 1) / 2) as i64;

    // Fast AABB rejection in 2x coordinates
    let min1x = a.0.min(b.0);
    let max1x = a.0.max(b.0);
    let min1y = a.1.min(b.1);
    let max1y = a.1.max(b.1);
    let min2x = c.0.min(d.0);
    let max2x = c.0.max(d.0);
    let min2y = c.1.min(d.1);
    let max2y = c.1.max(d.1);
    if max1x + req_2x <= min2x
        || max2x + req_2x <= min1x
        || max1y + req_2x <= min2y
        || max2y + req_2x <= min1y
    {
        return None;
    }

    // 1. Exact crossing/touching check (catches diagonal X-crossings even with zero shared grid cells!)
    if let Some(ix) = seg_intersect_2x(a, b, c, d) {
        return Some((
            PointNm {
                x_nm: (ix.0 / 2) as i64,
                y_nm: (ix.1 / 2) as i64,
            },
            0,
            req_nm,
        ));
    }

    // 2. Minimum endpoint-to-segment distance in 2x coordinates
    let candidates = [
        (a, point_seg_dist_sq_2x(a, c, d)),
        (b, point_seg_dist_sq_2x(b, c, d)),
        (c, point_seg_dist_sq_2x(c, a, b)),
        (d, point_seg_dist_sq_2x(d, a, b)),
    ];
    let mut best_d2 = i128::MAX;
    let mut best_mid = ((a.0 + c.0) / 2, (a.1 + c.1) / 2);
    for (p, (d2, q)) in candidates {
        if d2 < best_d2 {
            best_d2 = d2;
            best_mid = ((p.0 + q.0) / 2, (p.1 + q.1) / 2);
        }
    }

    let req_sq = req_2x * req_2x;
    if best_d2 < req_sq {
        let actual_nm = ((best_d2 as f64).sqrt() * 0.5).floor() as i64;
        Some((
            PointNm {
                x_nm: (best_mid.0 / 2) as i64,
                y_nm: (best_mid.1 / 2) as i64,
            },
            actual_nm,
            req_nm,
        ))
    } else {
        None
    }
}

/// Build the complete, order-invariant exact conflict witness list across all routed primitives.
pub fn build_exact_conflict_witnesses(
    traces: &[TracePrimitive],
    vias: &[ViaPrimitive],
    clearance_nm: i64,
) -> Vec<ConflictWitness> {
    let mut witnesses = Vec::new();
    let mut next_id = 1u32;

    // Sort indices by stable (net, edge_id, prim_id) so output is 100% invariant to input order!
    let mut t_order: Vec<usize> = (0..traces.len()).collect();
    t_order.sort_by(|&i, &j| {
        traces[i]
            .net
            .cmp(&traces[j].net)
            .then_with(|| traces[i].edge_id.cmp(&traces[j].edge_id))
            .then_with(|| traces[i].prim_id.cmp(&traces[j].prim_id))
    });

    for ii in 0..t_order.len() {
        let s1 = &traces[t_order[ii]];
        for jj in (ii + 1)..t_order.len() {
            let s2 = &traces[t_order[jj]];
            if let Some((pt, actual, req)) = check_segment_pair_violation_2x(s1, s2, clearance_nm) {
                witnesses.push(ConflictWitness {
                    id: next_id,
                    layer: s1.layer,
                    edge_a: s1.edge_id.clone(),
                    edge_b: s2.edge_id.clone(),
                    group_a: s1.group_id.clone(),
                    group_b: s2.group_id.clone(),
                    net_a: s1.net.clone(),
                    net_b: s2.net.clone(),
                    prim_a: s1.prim_id,
                    prim_b: s2.prim_id,
                    point_nm: pt,
                    actual_nm: actual,
                    required_nm: req,
                });
                next_id += 1;
            }
        }
    }

    // Via-to-trace and via-to-via checks on overlapping layers (using exact EasyEDA stackup membership!)
    for v in vias {
        let vp = (i128::from(v.center.x_nm) * 2, i128::from(v.center.y_nm) * 2);
        for s in traces {
            if s.net == v.net || !via_covers_layer(v, s.layer) {
                continue;
            }
            let a = (i128::from(s.a.x_nm) * 2, i128::from(s.a.y_nm) * 2);
            let b = (i128::from(s.b.x_nm) * 2, i128::from(s.b.y_nm) * 2);
            let req_2x = i128::from(v.diameter_nm) + i128::from(s.width_nm) + 2 * i128::from(clearance_nm.max(0));
            let (d2, q) = point_seg_dist_sq_2x(vp, a, b);
            if d2 < req_2x * req_2x {
                let actual = ((d2 as f64).sqrt() * 0.5).floor() as i64;
                witnesses.push(ConflictWitness {
                    id: next_id,
                    layer: s.layer,
                    edge_a: v.edge_id.clone(),
                    edge_b: s.edge_id.clone(),
                    group_a: v.group_id.clone(),
                    group_b: s.group_id.clone(),
                    net_a: v.net.clone(),
                    net_b: s.net.clone(),
                    prim_a: v.prim_id,
                    prim_b: s.prim_id,
                    point_nm: PointNm {
                        x_nm: ((vp.0 + q.0) / 4) as i64,
                        y_nm: ((vp.1 + q.1) / 4) as i64,
                    },
                    actual_nm: actual,
                    required_nm: ((req_2x + 1) / 2) as i64,
                });
                next_id += 1;
            }
        }
    }

    for i in 0..vias.len() {
        for j in (i + 1)..vias.len() {
            let v1 = &vias[i];
            let v2 = &vias[j];
            if v1.net == v2.net {
                continue;
            }
            let Some(common_layer) = vias_common_layer(v1, v2) else {
                continue;
            };
            let dx = (i128::from(v1.center.x_nm) - i128::from(v2.center.x_nm)) * 2;
            let dy = (i128::from(v1.center.y_nm) - i128::from(v2.center.y_nm)) * 2;
            let req_2x = i128::from(v1.diameter_nm) + i128::from(v2.diameter_nm) + 2 * i128::from(clearance_nm.max(0));
            let d2 = dx * dx + dy * dy;
            if d2 < req_2x * req_2x {
                let actual = ((d2 as f64).sqrt() * 0.5).floor() as i64;
                witnesses.push(ConflictWitness {
                    id: next_id,
                    layer: common_layer,
                    edge_a: v1.edge_id.clone(),
                    edge_b: v2.edge_id.clone(),
                    group_a: v1.group_id.clone(),
                    group_b: v2.group_id.clone(),
                    net_a: v1.net.clone(),
                    net_b: v2.net.clone(),
                    prim_a: v1.prim_id,
                    prim_b: v2.prim_id,
                    point_nm: PointNm {
                        x_nm: (v1.center.x_nm + v2.center.x_nm) / 2,
                        y_nm: (v1.center.y_nm + v2.center.y_nm) / 2,
                    },
                    actual_nm: actual,
                    required_nm: ((req_2x + 1) / 2) as i64,
                });
                next_id += 1;
            }
        }
    }

    witnesses
}

/// Exact 2x-integer-nm Euclidean clearance check between a trace segment (width `w`) and a solid
/// axis-aligned rectangle `rect` (e.g. a foreign copper pad). Preserves exact rounded-corner
/// Euclidean distances (no false positive on legal corners inside the expanded AABB!).
pub fn check_segment_rect_violation_2x(
    s: &TracePrimitive,
    rect: BoundsNm,
    rect_net: &str,
    clearance_nm: i64,
) -> Option<(PointNm, i64, i64)> {
    if !rect_net.is_empty() && s.net == rect_net {
        return None;
    }
    let a = (i128::from(s.a.x_nm) * 2, i128::from(s.a.y_nm) * 2);
    let b = (i128::from(s.b.x_nm) * 2, i128::from(s.b.y_nm) * 2);
    let rx0 = i128::from(rect.min_x_nm) * 2;
    let ry0 = i128::from(rect.min_y_nm) * 2;
    let rx1 = i128::from(rect.max_x_nm) * 2;
    let ry1 = i128::from(rect.max_y_nm) * 2;
    let req_2x = i128::from(s.width_nm) + 2 * i128::from(clearance_nm.max(0));
    let req_nm = ((req_2x + 1) / 2) as i64;

    // Fast AABB reject in 2x coordinates
    if a.0.max(b.0) + req_2x <= rx0
        || rx1 + req_2x <= a.0.min(b.0)
        || a.1.max(b.1) + req_2x <= ry0
        || ry1 + req_2x <= a.1.min(b.1)
    {
        return None;
    }

    // 1. Endpoint inside solid rectangle -> distance 0
    for &(px, py) in &[a, b] {
        if px >= rx0 && px <= rx1 && py >= ry0 && py <= ry1 {
            return Some((PointNm { x_nm: (px / 2) as i64, y_nm: (py / 2) as i64 }, 0, req_nm));
        }
    }

    // 2. Segment intersects any of the 4 rectangle edges -> distance 0
    let c0 = (rx0, ry0);
    let c1 = (rx1, ry0);
    let c2 = (rx1, ry1);
    let c3 = (rx0, ry1);
    let edges = [(c0, c1), (c1, c2), (c2, c3), (c3, c0)];
    for &(e0, e1) in &edges {
        if let Some(ix) = seg_intersect_2x(a, b, e0, e1) {
            return Some((PointNm { x_nm: (ix.0 / 2) as i64, y_nm: (ix.1 / 2) as i64 }, 0, req_nm));
        }
    }

    // 3. Minimum exact Euclidean squared distance between segment and rectangle boundary
    let mut best_d2 = i128::MAX;
    let mut best_mid = ((a.0 + rx0) / 2, (a.1 + ry0) / 2);
    for &p in &[a, b] {
        for &(e0, e1) in &edges {
            let (d2, q) = point_seg_dist_sq_2x(p, e0, e1);
            if d2 < best_d2 {
                best_d2 = d2;
                best_mid = ((p.0 + q.0) / 2, (p.1 + q.1) / 2);
            }
        }
    }
    for &corner in &[c0, c1, c2, c3] {
        let (d2, q) = point_seg_dist_sq_2x(corner, a, b);
        if d2 < best_d2 {
            best_d2 = d2;
            best_mid = ((corner.0 + q.0) / 2, (corner.1 + q.1) / 2);
        }
    }

    if best_d2 < req_2x * req_2x {
        let actual_nm = ((best_d2 as f64).sqrt() * 0.5).floor() as i64;
        Some((
            PointNm {
                x_nm: (best_mid.0 / 2) as i64,
                y_nm: (best_mid.1 / 2) as i64,
            },
            actual_nm,
            req_nm,
        ))
    } else {
        None
    }
}

/// Exact 2x-integer-nm Euclidean clearance check between a circular via and a solid rectangle.
pub fn check_via_rect_violation_2x(
    v: &ViaPrimitive,
    rect: BoundsNm,
    rect_net: &str,
    clearance_nm: i64,
) -> Option<(PointNm, i64, i64)> {
    if !rect_net.is_empty() && v.net == rect_net {
        return None;
    }
    let px = i128::from(v.center.x_nm) * 2;
    let py = i128::from(v.center.y_nm) * 2;
    let rx0 = i128::from(rect.min_x_nm) * 2;
    let ry0 = i128::from(rect.min_y_nm) * 2;
    let rx1 = i128::from(rect.max_x_nm) * 2;
    let ry1 = i128::from(rect.max_y_nm) * 2;
    let cx = px.clamp(rx0, rx1);
    let cy = py.clamp(ry0, ry1);
    let dx = px - cx;
    let dy = py - cy;
    let req_2x = i128::from(v.diameter_nm) + 2 * i128::from(clearance_nm.max(0));
    let d2 = dx * dx + dy * dy;
    if d2 < req_2x * req_2x {
        let actual_nm = ((d2 as f64).sqrt() * 0.5).floor() as i64;
        Some((
            PointNm {
                x_nm: ((px + cx) / 4) as i64,
                y_nm: ((py + cy) / 4) as i64,
            },
            actual_nm,
            ((req_2x + 1) / 2) as i64,
        ))
    } else {
        None
    }
}

/// Independent post-polish copper verification summary (V3.1 ROI #1, Codex Round 2 §1.2–1.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopperVerificationV1 {
    pub expected_edges: u32,
    pub connected_edges: u32,
    pub complete: bool,
    /// `Some(n)` iff every candidate pair in scope was checked; `None` on budget stop (never fakes 0!).
    pub conflicts: Option<u64>,
    pub conflicts_lower_bound: u64,
    pub spacing_pass: bool,
    pub checked_pairs: u64,
    pub first_hits: Vec<ConflictWitness>,
    pub stop_reason: Option<String>,
}

/// Zero-crate spatial-bucket broad-phase + exact 2x-nm narrow-phase verifier for final polished copper.
/// Checks ALL newly routed traces & vias against each other, foreign existing traces, and foreign pads,
/// using canonical `(z_min, max(x0), max(y0))` deduplication so every pair is verified at most once.
pub fn verify_final_copper_spatial(
    layers: &[i32],
    new_traces: &[TracePrimitive],
    new_vias: &[ViaPrimitive],
    existing_lines: &[TracePrimitive],
    pads: &[(String, String, i32, BoundsNm)], // (pad_id, net, layer, bounds)
    clearance_nm: i64,
    expected_edges: u32,
    connected_edges: u32,
) -> CopperVerificationV1 {
    #[derive(Clone, Copy)]
    enum Kind {
        NewTrace(usize),
        NewVia(usize),
        OldTrace(usize),
        Pad(usize),
    }
    #[derive(Clone, Copy)]
    struct Entry {
        kind: Kind,
        changed: bool,
        mask: u32,
        bb2: [i64; 4], // [min_x2, min_y2, max_x2, max_y2] expanded by width/2 + clearance
        span: [i64; 4], // [x0, x1, y0, y1]
    }

    const H_2X: i64 = 2_000_000; // 1.0 mm physical bucket pitch in 2x-nm coordinates
    const MAX_N_FAST: usize = 2048;
    const MAX_B_FAST: usize = 65_536;
    const MAX_M_FAST: usize = 32_768;
    const MAX_K_FAST: u64 = 32_768;
    const MAX_PAIR_BUDGET: u64 = 500_000;
    const MAX_HITS_KEEP: usize = 32;

    let nz = layers.len().min(32);
    let all_mask: u32 = if nz >= 32 { u32::MAX } else { (1u32 << nz).saturating_sub(1) };
    let layer_to_mask = |layer: i32| -> u32 {
        if layer == 0 || layer == 12 {
            return all_mask;
        }
        layers
            .iter()
            .position(|&l| l == layer)
            .map(|z| if z < 32 { 1u32 << z } else { 0 })
            .unwrap_or(0)
    };
    let via_to_mask = |v: &ViaPrimitive| -> u32 {
        let mut m = 0u32;
        for (z, &l) in layers.iter().enumerate().take(32) {
            if via_covers_layer(v, l) {
                m |= 1u32 << z;
            }
        }
        m
    };

    let c2 = i128::from(clearance_nm.max(0)) * 2;
    let mk_entry = |kind: Kind, changed: bool, mask: u32, raw_x0: i64, raw_y0: i64, raw_x1: i64, raw_y1: i64, pad_2x: i128| -> Option<Entry> {
        if mask == 0 {
            return None;
        }
        let l = (i128::from(raw_x0) * 2 - pad_2x).clamp(i128::from(i64::MIN / 2), i128::from(i64::MAX / 2)) as i64;
        let b = (i128::from(raw_y0) * 2 - pad_2x).clamp(i128::from(i64::MIN / 2), i128::from(i64::MAX / 2)) as i64;
        let r = (i128::from(raw_x1) * 2 + pad_2x).clamp(i128::from(i64::MIN / 2), i128::from(i64::MAX / 2)) as i64;
        let t = (i128::from(raw_y1) * 2 + pad_2x).clamp(i128::from(i64::MIN / 2), i128::from(i64::MAX / 2)) as i64;
        Some(Entry {
            kind,
            changed,
            mask,
            bb2: [l, b, r, t],
            span: [l.div_euclid(H_2X), r.div_euclid(H_2X), b.div_euclid(H_2X), t.div_euclid(H_2X)],
        })
    };

    let mut entries: Vec<Entry> = Vec::with_capacity(new_traces.len() + new_vias.len() + existing_lines.len() + pads.len());
    for (i, t) in new_traces.iter().enumerate() {
        let pad = i128::from(t.width_nm) + c2;
        if let Some(e) = mk_entry(Kind::NewTrace(i), true, layer_to_mask(t.layer), t.a.x_nm.min(t.b.x_nm), t.a.y_nm.min(t.b.y_nm), t.a.x_nm.max(t.b.x_nm), t.a.y_nm.max(t.b.y_nm), pad) {
            entries.push(e);
        }
    }
    for (i, v) in new_vias.iter().enumerate() {
        let pad = i128::from(v.diameter_nm) + c2;
        if let Some(e) = mk_entry(Kind::NewVia(i), true, via_to_mask(v), v.center.x_nm, v.center.y_nm, v.center.x_nm, v.center.y_nm, pad) {
            entries.push(e);
        }
    }
    for (i, t) in existing_lines.iter().enumerate() {
        let pad = i128::from(t.width_nm) + c2;
        if let Some(e) = mk_entry(Kind::OldTrace(i), false, layer_to_mask(t.layer), t.a.x_nm.min(t.b.x_nm), t.a.y_nm.min(t.b.y_nm), t.a.x_nm.max(t.b.x_nm), t.a.y_nm.max(t.b.y_nm), pad) {
            entries.push(e);
        }
    }
    for (i, (_, _, layer, b)) in pads.iter().enumerate() {
        // Pads are expanded by `c2` while traces are expanded by `w + c2`, so their expanded AABBs
        // intersect iff distance <= w/2 + 2c (conservative superset of w/2 + c!).
        if let Some(e) = mk_entry(Kind::Pad(i), false, layer_to_mask(*layer), b.min_x_nm, b.min_y_nm, b.max_x_nm, b.max_y_nm, c2) {
            entries.push(e);
        }
    }

    if entries.is_empty() || !entries.iter().any(|e| e.changed) {
        return CopperVerificationV1 {
            expected_edges,
            connected_edges,
            complete: true,
            conflicts: Some(0),
            conflicts_lower_bound: 0,
            spacing_pass: true,
            checked_pairs: 0,
            first_hits: vec![],
            stop_reason: None,
        };
    }

    let mut conflict_count: u64 = 0;
    let mut checked_pairs: u64 = 0;
    let mut first_hits: Vec<ConflictWitness> = Vec::new();
    let mut next_hit_id: u32 = 1;

    let mut check_pair = |ea: &Entry, eb: &Entry| -> u64 {
        if !(ea.changed || eb.changed) || (ea.mask & eb.mask) == 0 {
            return checked_pairs;
        }
        // Closed 2x-AABB overlap check
        if ea.bb2[2] < eb.bb2[0] || eb.bb2[2] < ea.bb2[0] || ea.bb2[3] < eb.bb2[1] || eb.bb2[3] < ea.bb2[1] {
            return checked_pairs;
        }
        checked_pairs += 1;

        let record = |w: ConflictWitness, cnt: &mut u64, hits: &mut Vec<ConflictWitness>| {
            *cnt += 1;
            if hits.len() < MAX_HITS_KEEP {
                hits.push(w);
            }
        };

        let trace_of = |k: Kind| -> Option<&TracePrimitive> {
            match k {
                Kind::NewTrace(i) => Some(&new_traces[i]),
                Kind::OldTrace(i) => Some(&existing_lines[i]),
                _ => None,
            }
        };

        match (ea.kind, eb.kind) {
            (Kind::NewTrace(_), Kind::NewTrace(_))
            | (Kind::NewTrace(_), Kind::OldTrace(_))
            | (Kind::OldTrace(_), Kind::NewTrace(_)) => {
                let s1 = trace_of(ea.kind).unwrap();
                let s2 = trace_of(eb.kind).unwrap();
                if let Some((pt, actual, req)) = check_segment_pair_violation_2x(s1, s2, clearance_nm) {
                    let id = next_hit_id;
                    next_hit_id += 1;
                    record(
                        ConflictWitness {
                            id,
                            layer: s1.layer,
                            edge_a: s1.edge_id.clone(),
                            edge_b: s2.edge_id.clone(),
                            group_a: s1.group_id.clone(),
                            group_b: s2.group_id.clone(),
                            net_a: s1.net.clone(),
                            net_b: s2.net.clone(),
                            prim_a: s1.prim_id,
                            prim_b: s2.prim_id,
                            point_nm: pt,
                            actual_nm: actual,
                            required_nm: req,
                        },
                        &mut conflict_count,
                        &mut first_hits,
                    );
                }
            }
            (Kind::NewVia(vi), Kind::NewTrace(ti)) | (Kind::NewTrace(ti), Kind::NewVia(vi)) => {
                let v = &new_vias[vi];
                let s = &new_traces[ti];
                if s.net != v.net && via_covers_layer(v, s.layer) {
                    let vp = (i128::from(v.center.x_nm) * 2, i128::from(v.center.y_nm) * 2);
                    let a = (i128::from(s.a.x_nm) * 2, i128::from(s.a.y_nm) * 2);
                    let b = (i128::from(s.b.x_nm) * 2, i128::from(s.b.y_nm) * 2);
                    let req_2x = i128::from(v.diameter_nm) + i128::from(s.width_nm) + c2;
                    let (d2, q) = point_seg_dist_sq_2x(vp, a, b);
                    if d2 < req_2x * req_2x {
                        let id = next_hit_id;
                        next_hit_id += 1;
                        record(
                            ConflictWitness {
                                id,
                                layer: s.layer,
                                edge_a: v.edge_id.clone(),
                                edge_b: s.edge_id.clone(),
                                group_a: v.group_id.clone(),
                                group_b: s.group_id.clone(),
                                net_a: v.net.clone(),
                                net_b: s.net.clone(),
                                prim_a: v.prim_id,
                                prim_b: s.prim_id,
                                point_nm: PointNm { x_nm: ((vp.0 + q.0) / 4) as i64, y_nm: ((vp.1 + q.1) / 4) as i64 },
                                actual_nm: ((d2 as f64).sqrt() * 0.5).floor() as i64,
                                required_nm: ((req_2x + 1) / 2) as i64,
                            },
                            &mut conflict_count,
                            &mut first_hits,
                        );
                    }
                }
            }
            (Kind::NewVia(vi), Kind::OldTrace(ti)) | (Kind::OldTrace(ti), Kind::NewVia(vi)) => {
                let v = &new_vias[vi];
                let s = &existing_lines[ti];
                if s.net != v.net && via_covers_layer(v, s.layer) {
                    let vp = (i128::from(v.center.x_nm) * 2, i128::from(v.center.y_nm) * 2);
                    let a = (i128::from(s.a.x_nm) * 2, i128::from(s.a.y_nm) * 2);
                    let b = (i128::from(s.b.x_nm) * 2, i128::from(s.b.y_nm) * 2);
                    let req_2x = i128::from(v.diameter_nm) + i128::from(s.width_nm) + c2;
                    let (d2, q) = point_seg_dist_sq_2x(vp, a, b);
                    if d2 < req_2x * req_2x {
                        let id = next_hit_id;
                        next_hit_id += 1;
                        record(
                            ConflictWitness {
                                id,
                                layer: s.layer,
                                edge_a: v.edge_id.clone(),
                                edge_b: s.edge_id.clone(),
                                group_a: v.group_id.clone(),
                                group_b: s.group_id.clone(),
                                net_a: v.net.clone(),
                                net_b: s.net.clone(),
                                prim_a: v.prim_id,
                                prim_b: s.prim_id,
                                point_nm: PointNm { x_nm: ((vp.0 + q.0) / 4) as i64, y_nm: ((vp.1 + q.1) / 4) as i64 },
                                actual_nm: ((d2 as f64).sqrt() * 0.5).floor() as i64,
                                required_nm: ((req_2x + 1) / 2) as i64,
                            },
                            &mut conflict_count,
                            &mut first_hits,
                        );
                    }
                }
            }
            (Kind::NewVia(i), Kind::NewVia(j)) => {
                let v1 = &new_vias[i];
                let v2 = &new_vias[j];
                if v1.net != v2.net {
                    if let Some(cl) = vias_common_layer(v1, v2) {
                        let dx = (i128::from(v1.center.x_nm) - i128::from(v2.center.x_nm)) * 2;
                        let dy = (i128::from(v1.center.y_nm) - i128::from(v2.center.y_nm)) * 2;
                        let req_2x = i128::from(v1.diameter_nm) + i128::from(v2.diameter_nm) + c2;
                        let d2 = dx * dx + dy * dy;
                        if d2 < req_2x * req_2x {
                            let id = next_hit_id;
                            next_hit_id += 1;
                            record(
                                ConflictWitness {
                                    id,
                                    layer: cl,
                                    edge_a: v1.edge_id.clone(),
                                    edge_b: v2.edge_id.clone(),
                                    group_a: v1.group_id.clone(),
                                    group_b: v2.group_id.clone(),
                                    net_a: v1.net.clone(),
                                    net_b: v2.net.clone(),
                                    prim_a: v1.prim_id,
                                    prim_b: v2.prim_id,
                                    point_nm: PointNm {
                                        x_nm: (v1.center.x_nm + v2.center.x_nm) / 2,
                                        y_nm: (v1.center.y_nm + v2.center.y_nm) / 2,
                                    },
                                    actual_nm: ((d2 as f64).sqrt() * 0.5).floor() as i64,
                                    required_nm: ((req_2x + 1) / 2) as i64,
                                },
                                &mut conflict_count,
                                &mut first_hits,
                            );
                        }
                    }
                }
            }
            (Kind::NewTrace(ti), Kind::Pad(pi)) | (Kind::Pad(pi), Kind::NewTrace(ti)) => {
                let s = &new_traces[ti];
                let (pid, pnet, player, pbounds) = &pads[pi];
                if (*player == 12 || *player == 0 || *player == s.layer) && (pnet.is_empty() || s.net != *pnet) {
                    if let Some((pt, actual, req)) = check_segment_rect_violation_2x(s, *pbounds, pnet, clearance_nm) {
                        let id = next_hit_id;
                        next_hit_id += 1;
                        record(
                            ConflictWitness {
                                id,
                                layer: s.layer,
                                edge_a: s.edge_id.clone(),
                                edge_b: format!("PAD:{pid}"),
                                group_a: s.group_id.clone(),
                                group_b: pnet.clone(),
                                net_a: s.net.clone(),
                                net_b: pnet.clone(),
                                prim_a: s.prim_id,
                                prim_b: (pi + 1) as u32,
                                point_nm: pt,
                                actual_nm: actual,
                                required_nm: req,
                            },
                            &mut conflict_count,
                            &mut first_hits,
                        );
                    }
                }
            }
            (Kind::NewVia(vi), Kind::Pad(pi)) | (Kind::Pad(pi), Kind::NewVia(vi)) => {
                let v = &new_vias[vi];
                let (pid, pnet, player, pbounds) = &pads[pi];
                let layer_hit = *player == 12 || *player == 0 || via_covers_layer(v, *player);
                if layer_hit && (pnet.is_empty() || v.net != *pnet) {
                    if let Some((pt, actual, req)) = check_via_rect_violation_2x(v, *pbounds, pnet, clearance_nm) {
                        let id = next_hit_id;
                        next_hit_id += 1;
                        record(
                            ConflictWitness {
                                id,
                                layer: if *player == 12 || *player == 0 { layers[0] } else { *player },
                                edge_a: v.edge_id.clone(),
                                edge_b: format!("PAD:{pid}"),
                                group_a: v.group_id.clone(),
                                group_b: pnet.clone(),
                                net_a: v.net.clone(),
                                net_b: pnet.clone(),
                                prim_a: v.prim_id,
                                prim_b: (pi + 1) as u32,
                                point_nm: pt,
                                actual_nm: actual,
                                required_nm: req,
                            },
                            &mut conflict_count,
                            &mut first_hits,
                        );
                    }
                }
            }
            _ => {}
        }
        checked_pairs
    };

    // Estimate spatial-bucket fast-path workload (N, B, M, K)
    let mut min_bx = i64::MAX;
    let mut max_bx = i64::MIN;
    let mut min_by = i64::MAX;
    let mut max_by = i64::MIN;
    let mut total_m: u64 = 0;
    for e in &entries {
        min_bx = min_bx.min(e.span[0]);
        max_bx = max_bx.max(e.span[1]);
        min_by = min_by.min(e.span[2]);
        max_by = max_by.max(e.span[3]);
        let wx = (e.span[1] - e.span[0] + 1).max(0) as u64;
        let wy = (e.span[3] - e.span[2] + 1).max(0) as u64;
        total_m = total_m.saturating_add(wx.saturating_mul(wy).saturating_mul(e.mask.count_ones() as u64));
    }
    let nx_u64 = (max_bx - min_bx + 1).max(0) as u64;
    let ny_u64 = (max_by - min_by + 1).max(0) as u64;
    let total_b = nx_u64.saturating_mul(ny_u64).saturating_mul(nz as u64);

    let mut used_fast = false;
    if entries.len() <= MAX_N_FAST && total_b > 0 && total_b <= MAX_B_FAST as u64 && total_m <= MAX_M_FAST as u64 {
        let nx = nx_u64 as usize;
        let ny = ny_u64 as usize;
        let b_len = total_b as usize;
        let mut offsets = vec![0u32; b_len + 1];
        for e in &entries {
            for z in 0..nz {
                if (e.mask & (1u32 << z)) == 0 {
                    continue;
                }
                for by in e.span[2]..=e.span[3] {
                    let ly = (by - min_by) as usize;
                    let row_base = (z * ny + ly) * nx;
                    for bx in e.span[0]..=e.span[1] {
                        let lx = (bx - min_bx) as usize;
                        offsets[row_base + lx + 1] += 1;
                    }
                }
            }
        }
        let mut total_k: u64 = 0;
        for b in 0..b_len {
            let n = offsets[b + 1] as u64;
            total_k = total_k.saturating_add(n.saturating_mul(n.saturating_sub(1)) / 2);
        }
        if total_k <= MAX_K_FAST {
            used_fast = true;
            for b in 0..b_len {
                offsets[b + 1] += offsets[b];
            }
            let mut cursor = offsets[..b_len].to_vec();
            let mut ids = vec![0u32; offsets[b_len] as usize];
            for (ei, e) in entries.iter().enumerate() {
                for z in 0..nz {
                    if (e.mask & (1u32 << z)) == 0 {
                        continue;
                    }
                    for by in e.span[2]..=e.span[3] {
                        let ly = (by - min_by) as usize;
                        let row_base = (z * ny + ly) * nx;
                        for bx in e.span[0]..=e.span[1] {
                            let lx = (bx - min_bx) as usize;
                            let k = row_base + lx;
                            ids[cursor[k] as usize] = ei as u32;
                            cursor[k] += 1;
                        }
                    }
                }
            }
            // Canonical deduplication: check each pair ONLY in (lowest common layer z, max x0, max y0)
            for z in 0..nz {
                for ly in 0..ny {
                    let by = min_by + ly as i64;
                    let row_base = (z * ny + ly) * nx;
                    for lx in 0..nx {
                        let bx = min_bx + lx as i64;
                        let k = row_base + lx;
                        let slice = &ids[offsets[k] as usize..offsets[k + 1] as usize];
                        for ii in 0..slice.len() {
                            let a_idx = slice[ii] as usize;
                            let ea = &entries[a_idx];
                            for jj in (ii + 1)..slice.len() {
                                let b_idx = slice[jj] as usize;
                                let eb = &entries[b_idx];
                                let common = ea.mask & eb.mask;
                                if common != 0
                                    && z as u32 == common.trailing_zeros()
                                    && bx == ea.span[0].max(eb.span[0])
                                    && by == ea.span[2].max(eb.span[2])
                                {
                                    check_pair(ea, eb);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut complete = true;
    let mut stop_reason: Option<String> = None;
    if !used_fast {
        // Exact slow-path fallback with strict pair-budget safety guard (never reports false 0 on stop!)
        'outer: for i in 0..entries.len() {
            for j in (i + 1)..entries.len() {
                if check_pair(&entries[i], &entries[j]) >= MAX_PAIR_BUDGET {
                    complete = false;
                    stop_reason = Some("pair_budget_exceeded".into());
                    break 'outer;
                }
            }
        }
    }

    CopperVerificationV1 {
        expected_edges,
        connected_edges,
        complete,
        conflicts: if complete { Some(conflict_count) } else { None },
        conflicts_lower_bound: conflict_count,
        spacing_pass: complete && conflict_count == 0,
        checked_pairs,
        first_hits,
        stop_reason,
    }
}

/// Compute per-grid-cell conflict overflow `o_k(u) = max_component(|N_comp| - 1)`.
/// Separate disjoint conflicts in the same cell (e.g., `A-B` and `C-D`) yield overflow `1`, NOT `3`!
pub fn compute_cell_component_overflow(
    witnesses: &[ConflictWitness],
    origin: PointNm,
    pitch_nm: i64,
) -> BTreeMap<(i32, i64, i64), u16> {
    let mut cell_edges: BTreeMap<(i32, i64, i64), Vec<(&str, &str)>> = BTreeMap::new();
    let p = pitch_nm.max(1);
    for w in witnesses {
        let gx = (w.point_nm.x_nm - origin.x_nm).div_euclid(p);
        let gy = (w.point_nm.y_nm - origin.y_nm).div_euclid(p);
        cell_edges
            .entry((w.layer, gx, gy))
            .or_default()
            .push((w.net_a.as_str(), w.net_b.as_str()));
    }

    let mut overflow = BTreeMap::new();
    for (cell, pairs) in cell_edges {
        // Build connected components over nets conflicting in this cell
        let mut adj: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        for (a, b) in pairs {
            adj.entry(a).or_default().insert(b);
            adj.entry(b).or_default().insert(a);
        }
        let mut vis: BTreeSet<&str> = BTreeSet::new();
        let mut max_comp = 0usize;
        for &node in adj.keys() {
            if vis.contains(node) {
                continue;
            }
            let mut stack = vec![node];
            vis.insert(node);
            let mut sz = 0usize;
            while let Some(cur) = stack.pop() {
                sz += 1;
                if let Some(nbs) = adj.get(cur) {
                    for &nb in nbs {
                        if vis.insert(nb) {
                            stack.push(nb);
                        }
                    }
                }
            }
            if sz > max_comp {
                max_comp = sz;
            }
        }
        if max_comp > 1 {
            overflow.insert(cell, (max_comp - 1) as u16);
        }
    }
    overflow
}

// ============================================================================
// 16-Byte 3-Tier Offline Schedule Table (Paper 8 §4.2)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ScheduleTier {
    Normal = 0,
    PersistentJam = 1,
    Migrating = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TierParams {
    /// Multiplier on base present penalty `a_k` in Q8 fixed point (`256 == 1.0`).
    pub a_mult_q8: u32,
    pub hist_gain_b: u16,
    /// History decay numerator out of 8 (`8 == 1.0`, `7 == 7/8`).
    pub rho_num8: u16,
    pub hist_weight_lambda: u32,
}

impl ScheduleTier {
    pub const fn params(self) -> TierParams {
        match self {
            ScheduleTier::Normal => TierParams {
                a_mult_q8: 256,
                hist_gain_b: 4,
                rho_num8: 8,
                hist_weight_lambda: 2,
            },
            ScheduleTier::PersistentJam => TierParams {
                a_mult_q8: 384, // 1.5x
                hist_gain_b: 8,
                rho_num8: 8,
                hist_weight_lambda: 3,
            },
            ScheduleTier::Migrating => TierParams {
                a_mult_q8: 256,
                hist_gain_b: 2,
                rho_num8: 7, // 7/8 decay for stale hotspots
                hist_weight_lambda: 1,
            },
        }
    }

    pub const fn from_u8(v: u8) -> Self {
        match v {
            1 => ScheduleTier::PersistentJam,
            2 => ScheduleTier::Migrating,
            _ => ScheduleTier::Normal,
        }
    }
}

/// 16-bucket compact offline schedule lookup table (`[u8; 16]`) with single-step transition guard
/// and active-trial degradation rollback to `Normal`.
///
/// V3.2 fix (Wave-3 S1 audit §4.2): separates flat/non-improving rounds in `Normal`
/// (which trigger proposing `PersistentJam` / `Migrating`) from strict degradations observed
/// *after* actually executing a non-`Normal` trial tier, ensuring both non-`Normal` tiers are
/// provably reachable instead of deadlocked by `consecutive_worse >= 2`.
#[derive(Debug, Clone)]
pub struct OfflineScheduleTable {
    pub table: [u8; 16],
    pub cur_tier: ScheduleTier,
    /// Strict degradation counter observed while actively trialing a non-`Normal` tier.
    pub consecutive_worse: u8,
    /// Number of completed rounds executed in the current non-`Normal` tier.
    pub trial_rounds_run: u8,
}

impl Default for OfflineScheduleTable {
    fn default() -> Self {
        // Default safe heuristic prior across 4-bit bucket:
        // bit0: stagnant_trigger, bit1: jaccard>=0.5, bit2: budget_or_via_fail>=0.25, bit3: rem_budget<0.3
        let mut table = [0u8; 16];
        for b in 0..16usize {
            let stagnant = (b & 1) != 0;
            let high_jaccard = (b & 2) != 0;
            table[b] = if stagnant && high_jaccard {
                ScheduleTier::PersistentJam as u8
            } else if !high_jaccard && stagnant {
                ScheduleTier::Migrating as u8
            } else {
                ScheduleTier::Normal as u8
            };
        }
        Self {
            table,
            cur_tier: ScheduleTier::Normal,
            consecutive_worse: 0,
            trial_rounds_run: 0,
        }
    }
}

impl OfflineScheduleTable {
    /// Legacy 5-arg wrapper: treats `!improved_over_prev` as degradation only once a non-Normal
    /// tier has already executed at least one round.
    pub fn step(
        &mut self,
        stagnant_trigger: bool,
        high_jaccard: bool,
        high_via_fail: bool,
        low_rem_budget: bool,
        improved_over_prev: bool,
    ) -> TierParams {
        self.step_v2(
            stagnant_trigger,
            high_jaccard,
            high_via_fail,
            low_rem_budget,
            improved_over_prev,
            !improved_over_prev,
        )
    }

    /// V3.2 reachability-safe transition: separates `improved` (strictly better) from
    /// `strictly_worse` (strictly worse; flat `==` does NOT count as degradation) and tracks
    /// rollback only while actively trialing a non-`Normal` tier.
    pub fn step_v2(
        &mut self,
        stagnant_trigger: bool,
        high_jaccard: bool,
        high_via_fail: bool,
        low_rem_budget: bool,
        improved_over_prev: bool,
        strictly_worse: bool,
    ) -> TierParams {
        if self.cur_tier != ScheduleTier::Normal {
            self.trial_rounds_run = self.trial_rounds_run.saturating_add(1);
            if improved_over_prev {
                self.consecutive_worse = 0;
            } else if strictly_worse {
                self.consecutive_worse = self.consecutive_worse.saturating_add(1);
            }
            if self.consecutive_worse >= 2 {
                self.cur_tier = ScheduleTier::Normal;
                self.consecutive_worse = 0;
                self.trial_rounds_run = 0;
                return self.cur_tier.params();
            }
        } else {
            self.consecutive_worse = 0;
            self.trial_rounds_run = 0;
        }

        let idx = (stagnant_trigger as usize)
            | ((high_jaccard as usize) << 1)
            | ((high_via_fail as usize) << 2)
            | ((low_rem_budget as usize) << 3);
        let target = ScheduleTier::from_u8(self.table[idx]);
        // At most one tier transition per step; revert via Normal between Jam and Migrating
        let next = match (self.cur_tier, target) {
            (ScheduleTier::PersistentJam, ScheduleTier::Migrating)
            | (ScheduleTier::Migrating, ScheduleTier::PersistentJam) => ScheduleTier::Normal,
            _ => target,
        };
        if next != self.cur_tier {
            self.cur_tier = next;
            self.consecutive_worse = 0;
            self.trial_rounds_run = 0;
        }
        self.cur_tier.params()
    }
}

// ============================================================================
// `congestion/v2` Sparse RLE Heatmap Codec (Paper 8 §4.3)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CongestionRun {
    pub z: u8,
    pub y: u32,
    pub x0: u32,
    pub len: u32,
    pub overflow: u16,
    pub history: u8,
    pub age: u8,
    pub endpoint_seed: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CongestionHeatmapV2 {
    pub origin_nm: PointNm,
    pub pitch_nm: i64,
    pub shape_zyx: [u32; 3],
    pub layers: Vec<i32>,
    pub round: u16,
    pub runs: Vec<CongestionRun>,
}

impl CongestionHeatmapV2 {
    /// Lossless 3-channel RLE encoding (compatibility wrapper setting `endpoint_seed = 0`).
    pub fn encode_rle(
        origin_nm: PointNm,
        pitch_nm: i64,
        shape_zyx: [u32; 3],
        layers: Vec<i32>,
        round: u16,
        cells: &BTreeMap<(u8, u32, u32), (u16, u8, u8)>, // (z, y, x) -> (overflow, history, age)
    ) -> Self {
        let cells4: BTreeMap<(u8, u32, u32), (u16, u8, u8, u8)> = cells
            .iter()
            .map(|(&k, &(ov, hist, age))| (k, (ov, hist, age, 0)))
            .collect();
        Self::encode_rle4(origin_nm, pitch_nm, shape_zyx, layers, round, &cells4)
    }

    /// Lossless 4-channel RLE encoding separating real conflict overflow/history/age from unresolved `endpoint_seed`.
    pub fn encode_rle4(
        origin_nm: PointNm,
        pitch_nm: i64,
        shape_zyx: [u32; 3],
        layers: Vec<i32>,
        round: u16,
        cells: &BTreeMap<(u8, u32, u32), (u16, u8, u8, u8)>, // (z, y, x) -> (overflow, history, age, endpoint_seed)
    ) -> Self {
        let mut runs: Vec<CongestionRun> = Vec::new();
        for (&(z, y, x), &(ov, hist, age, ep)) in cells {
            if ov == 0 && hist == 0 && age == 0 && ep == 0 {
                continue;
            }
            if let Some(last) = runs.last_mut() {
                if last.z == z
                    && last.y == y
                    && last.x0 + last.len == x
                    && last.overflow == ov
                    && last.history == hist
                    && last.age == age
                    && last.endpoint_seed == ep
                {
                    last.len += 1;
                    continue;
                }
            }
            runs.push(CongestionRun {
                z,
                y,
                x0: x,
                len: 1,
                overflow: ov,
                history: hist,
                age,
                endpoint_seed: ep,
            });
        }
        Self {
            origin_nm,
            pitch_nm,
            shape_zyx,
            layers,
            round,
            runs,
        }
    }

    /// Lossless decode back to sparse 3-channel `(overflow, history, age)` map.
    pub fn decode_rle(&self) -> BTreeMap<(u8, u32, u32), (u16, u8, u8)> {
        let mut out = BTreeMap::new();
        for r in &self.runs {
            for dx in 0..r.len {
                out.insert((r.z, r.y, r.x0 + dx), (r.overflow, r.history, r.age));
            }
        }
        out
    }

    /// Lossless decode back to sparse 4-channel `(overflow, history, age, endpoint_seed)` map.
    pub fn decode_rle4(&self) -> BTreeMap<(u8, u32, u32), (u16, u8, u8, u8)> {
        let mut out = BTreeMap::new();
        for r in &self.runs {
            for dx in 0..r.len {
                out.insert((r.z, r.y, r.x0 + dx), (r.overflow, r.history, r.age, r.endpoint_seed));
            }
        }
        out
    }
}

// ============================================================================
// Negotiated Congestion 8-Round 2D/Multi-Layer Grid PathFinder Core (Paper 8 §4.2)
// ============================================================================

#[derive(Debug, Clone)]
pub struct PfNetJob {
    pub id: String,
    pub group_id: String,
    pub net: String,
    pub start: (usize, usize, usize), // (z, gx, gy)
    pub goal: (usize, usize, usize),
    pub priority: i32,
}

#[derive(Debug, Clone)]
pub struct PfGridSpec {
    pub layers: Vec<i32>,
    pub width: usize,
    pub height: usize,
    pub origin_nm: PointNm,
    pub pitch_nm: i64,
    pub track_width_nm: i64,
    pub clearance_nm: i64,
    pub allow_vias: bool,
    pub blocked_cells: BTreeSet<(usize, usize, usize)>,
}

#[derive(Debug, Clone)]
pub struct PfSolution {
    pub paths: BTreeMap<String, Vec<(usize, usize, usize)>>,
    pub unresolved: Vec<String>,
    pub rounds_used: usize,
    pub total_vias: usize,
    pub total_steps: usize,
    pub witnesses_in_final: usize,
    pub heatmap: CongestionHeatmapV2,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
struct PfNode {
    f: u64,
    g: u64,
    z: usize,
    x: usize,
    y: usize,
}

impl Ord for PfNode {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .f
            .cmp(&self.f)
            .then_with(|| other.g.cmp(&self.g))
            .then_with(|| self.z.cmp(&other.z))
            .then_with(|| self.y.cmp(&other.y))
            .then_with(|| self.x.cmp(&other.x))
    }
}

impl PartialOrd for PfNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Run bounded 8-round PathFinder negotiated congestion routing with exact 2x-nm verification
/// and reversible group-level transactions. Always delivers a verified 0-conflict snapshot!
pub fn solve_pathfinder_negotiated(
    spec: &PfGridSpec,
    jobs: &[PfNetJob],
    max_rounds: usize,
) -> PfSolution {
    let nz = spec.layers.len();
    let total_cells = nz * spec.width * spec.height;
    let idx = |z: usize, x: usize, y: usize| -> usize { (z * spec.height + y) * spec.width + x };
    let to_pt = |x: usize, y: usize| -> PointNm {
        PointNm {
            x_nm: spec.origin_nm.x_nm + (x as i64) * spec.pitch_nm,
            y_nm: spec.origin_nm.y_nm + (y as i64) * spec.pitch_nm,
        }
    };

    // Deterministic job ordering: higher priority first, then shorter Manhattan, then ID
    let mut order: Vec<usize> = (0..jobs.len()).collect();
    order.sort_by(|&a, &b| {
        let ja = &jobs[a];
        let jb = &jobs[b];
        let da = ja.start.1.abs_diff(ja.goal.1) + ja.start.2.abs_diff(ja.goal.2);
        let db = jb.start.1.abs_diff(jb.goal.1) + jb.start.2.abs_diff(jb.goal.2);
        jb.priority
            .cmp(&ja.priority)
            .then_with(|| da.cmp(&db))
            .then_with(|| ja.id.cmp(&jb.id))
    });

    // Cell occupancy maps: cell -> set of distinct occupying nets
    let mut occ_nets: Vec<BTreeSet<String>> = vec![BTreeSet::new(); total_cells];
    let mut history: Vec<u8> = vec![0; total_cells];
    let mut age: Vec<u8> = vec![0; total_cells];
    let mut cur_paths: BTreeMap<String, Vec<(usize, usize, usize)>> = BTreeMap::new();

    // Helper: route a single net on the grid under frozen present/history costs
    let route_one = |job: &PfNetJob,
                     occ: &[BTreeSet<String>],
                     hist: &[u8],
                     a_pen: u64,
                     lambda: u64,
                     hard_only: bool|
     -> Option<Vec<(usize, usize, usize)>> {
        let mut g_best = vec![u64::MAX; total_cells];
        let mut parent = vec![usize::MAX; total_cells];
        let mut heap = BinaryHeap::new();
        let s_idx = idx(job.start.0, job.start.1, job.start.2);
        let t_idx = idx(job.goal.0, job.goal.1, job.goal.2);
        let via_cost = 60u64;
        let h_fn = |z: usize, x: usize, y: usize| -> u64 {
            let man = (x.abs_diff(job.goal.1) + y.abs_diff(job.goal.2)) as u64 * 10;
            if z == job.goal.0 { man } else { man + via_cost }
        };

        g_best[s_idx] = 0;
        heap.push(PfNode {
            f: h_fn(job.start.0, job.start.1, job.start.2),
            g: 0,
            z: job.start.0,
            x: job.start.1,
            y: job.start.2,
        });

        let dirs: [(isize, isize); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
        let mut found = false;
        while let Some(cur) = heap.pop() {
            let ci = idx(cur.z, cur.x, cur.y);
            if cur.g > g_best[ci] {
                continue;
            }
            if ci == t_idx {
                found = true;
                break;
            }
            for &(dx, dy) in &dirs {
                let nx = cur.x as isize + dx;
                let ny = cur.y as isize + dy;
                if nx < 0 || ny < 0 || nx >= spec.width as isize || ny >= spec.height as isize {
                    continue;
                }
                let ux = nx as usize;
                let uy = ny as usize;
                let ni = idx(cur.z, ux, uy);
                if ni != t_idx && spec.blocked_cells.contains(&(cur.z, ux, uy)) {
                    continue;
                }
                let foreign_cnt = occ[ni].iter().filter(|n| **n != job.net).count() as u64;
                if hard_only && foreign_cnt > 0 {
                    continue;
                }
                let step = 10u64
                    .saturating_add(10u64.saturating_mul(a_pen).saturating_mul(foreign_cnt))
                    .saturating_add(lambda.saturating_mul(hist[ni] as u64));
                let ng = cur.g.saturating_add(step);
                if ng < g_best[ni] {
                    g_best[ni] = ng;
                    parent[ni] = ci;
                    heap.push(PfNode {
                        f: ng.saturating_add(h_fn(cur.z, ux, uy)),
                        g: ng,
                        z: cur.z,
                        x: ux,
                        y: uy,
                    });
                }
            }
            if spec.allow_vias && nz > 1 {
                for tz in 0..nz {
                    if tz == cur.z {
                        continue;
                    }
                    let ni = idx(tz, cur.x, cur.y);
                    if ni != t_idx && spec.blocked_cells.contains(&(tz, cur.x, cur.y)) {
                        continue;
                    }
                    let foreign_cnt = occ[ni].iter().filter(|n| **n != job.net).count() as u64;
                    if hard_only && foreign_cnt > 0 {
                        continue;
                    }
                    let ng = cur
                        .g
                        .saturating_add(via_cost)
                        .saturating_add(10u64.saturating_mul(a_pen).saturating_mul(foreign_cnt))
                        .saturating_add(lambda.saturating_mul(hist[ni] as u64));
                    if ng < g_best[ni] {
                        g_best[ni] = ng;
                        parent[ni] = ci;
                        heap.push(PfNode {
                            f: ng.saturating_add(h_fn(tz, cur.x, cur.y)),
                            g: ng,
                            z: tz,
                            x: cur.x,
                            y: cur.y,
                        });
                    }
                }
            }
        }
        if !found {
            return None;
        }
        let mut path = Vec::new();
        let mut cur = t_idx;
        let plane = spec.width * spec.height;
        loop {
            let z = cur / plane;
            let rem = cur % plane;
            let y = rem / spec.width;
            let x = rem % spec.width;
            path.push((z, x, y));
            if cur == s_idx {
                break;
            }
            let p = parent[cur];
            if p == usize::MAX {
                return None;
            }
            cur = p;
        }
        path.reverse();
        Some(path)
    };

    // Convert paths to physical primitives and verify exact 2x-nm conflict witnesses
    let paths_to_witnesses = |paths: &BTreeMap<String, Vec<(usize, usize, usize)>>| -> Vec<ConflictWitness> {
        let job_map: HashMap<&str, &PfNetJob> = jobs.iter().map(|j| (j.id.as_str(), j)).collect();
        let mut traces = Vec::new();
        let mut vias = Vec::new();
        let mut pid = 1u32;
        for (eid, cells) in paths {
            let job = job_map[eid.as_str()];
            for w in cells.windows(2) {
                if w[0].0 == w[1].0 {
                    traces.push(TracePrimitive {
                        prim_id: pid,
                        edge_id: job.id.clone(),
                        group_id: job.group_id.clone(),
                        net: job.net.clone(),
                        layer: spec.layers[w[0].0],
                        width_nm: spec.track_width_nm,
                        a: to_pt(w[0].1, w[0].2),
                        b: to_pt(w[1].1, w[1].2),
                    });
                    pid += 1;
                } else {
                    let l0 = spec.layers[w[0].0];
                    let l1 = spec.layers[w[1].0];
                    vias.push(ViaPrimitive {
                        prim_id: pid,
                        edge_id: job.id.clone(),
                        group_id: job.group_id.clone(),
                        net: job.net.clone(),
                        center: to_pt(w[0].1, w[0].2),
                        diameter_nm: spec.track_width_nm,
                        layer_min: l0.min(l1),
                        layer_max: l0.max(l1),
                        layers: spec.layers.clone(),
                    });
                    pid += 1;
                }
            }
        }
        build_exact_conflict_witnesses(&traces, &vias, spec.clearance_nm)
    };

    let measure_solution = |paths: &BTreeMap<String, Vec<(usize, usize, usize)>>| -> (usize, usize, usize) {
        let unresolved = jobs.len() - paths.len();
        let mut vias = 0usize;
        let mut steps = 0usize;
        for cells in paths.values() {
            for w in cells.windows(2) {
                if w[0].0 != w[1].0 {
                    vias += 1;
                } else {
                    steps += 1;
                }
            }
        }
        (unresolved, vias, steps)
    };

    // Seed pass: strict hard-only route to establish verified baseline
    let mut best_paths: BTreeMap<String, Vec<(usize, usize, usize)>> = BTreeMap::new();
    for &ji in &order {
        let job = &jobs[ji];
        if let Some(p) = route_one(job, &occ_nets, &history, 1, 0, true) {
            for &(z, x, y) in &p {
                occ_nets[idx(z, x, y)].insert(job.net.clone());
            }
            best_paths.insert(job.id.clone(), p.clone());
            cur_paths.insert(job.id.clone(), p);
        }
    }
    let mut best_score = measure_solution(&best_paths);
    let mut best_witness_count = paths_to_witnesses(&best_paths).len();

    // Negotiated congestion loop (up to `max_rounds`, default 8)
    let mut scheduler = OfflineScheduleTable::default();
    let mut prev_witness_count = usize::MAX;
    let mut prev_hot_cells: BTreeSet<(i32, i64, i64)> = BTreeSet::new();
    let mut stagnant_rounds = 0u8;
    let mut rounds_used = 0usize;
    let mut latest_heat_cells: BTreeMap<(u8, u32, u32), (u16, u8, u8)> = BTreeMap::new();

    // Enter negotiated loop whenever seed has EITHER unresolved jobs OR physical sweep witnesses!
    if best_score.0 > 0 || best_witness_count > 0 {
        // Base present penalty grows as min(64, 2 * (3/2)^k)
        let mut a_base_q8: u32 = 512; // 2.0 in Q8
        let mut tier = ScheduleTier::Normal.params();

        for k in 0..max_rounds {
            rounds_used = k + 1;
            let a_eff = (((a_base_q8 as u64 * tier.a_mult_q8 as u64) >> 16).max(1)).min(64);
            let lam = tier.hist_weight_lambda as u64;

            // Rip-up & reroute all jobs (keeping differential/group atomic rollback)
            // Group jobs by group_id in deterministic order
            let mut groups_ordered: Vec<String> = Vec::new();
            for &ji in &order {
                let g = &jobs[ji].group_id;
                if !groups_ordered.contains(g) {
                    groups_ordered.push(g.clone());
                }
            }
            for gid in &groups_ordered {
                let members: Vec<&PfNetJob> = order
                    .iter()
                    .map(|&ji| &jobs[ji])
                    .filter(|j| &j.group_id == gid)
                    .collect();

                // Detach old occupancy of this group
                let mut saved_old: Vec<(String, Vec<(usize, usize, usize)>)> = Vec::new();
                for m in &members {
                    if let Some(old_p) = cur_paths.remove(&m.id) {
                        for &(z, x, y) in &old_p {
                            // Rebuild cell net membership cleanly after detach
                            occ_nets[idx(z, x, y)].remove(&m.net);
                        }
                        saved_old.push((m.id.clone(), old_p));
                    }
                }
                // Re-stamp any other remaining edge of same net
                for (eid, p) in &cur_paths {
                    if let Some(other) = jobs.iter().find(|j| &j.id == eid) {
                        for &(z, x, y) in p {
                            occ_nets[idx(z, x, y)].insert(other.net.clone());
                        }
                    }
                }

                // Route all members of the group; if any fails in a multi-member group, roll back entire group!
                let mut new_group_paths: Vec<(String, String, Vec<(usize, usize, usize)>)> = Vec::new();
                let mut group_ok = true;
                for m in &members {
                    if let Some(np) = route_one(m, &occ_nets, &history, a_eff, lam, false) {
                        for &(z, x, y) in &np {
                            occ_nets[idx(z, x, y)].insert(m.net.clone());
                        }
                        new_group_paths.push((m.id.clone(), m.net.clone(), np));
                    } else {
                        group_ok = false;
                        break;
                    }
                }

                if group_ok {
                    for (eid, _, np) in new_group_paths {
                        cur_paths.insert(eid, np);
                    }
                } else {
                    // Atomic rollback: remove partial new paths & restore saved old paths
                    for (_, net, np) in new_group_paths {
                        for &(z, x, y) in &np {
                            occ_nets[idx(z, x, y)].remove(&net);
                        }
                    }
                    for (eid, old_p) in saved_old {
                        cur_paths.insert(eid, old_p);
                    }
                    // Refresh occ_nets cleanly
                    for cell in &mut occ_nets {
                        cell.clear();
                    }
                    for (eid, p) in &cur_paths {
                        if let Some(j) = jobs.iter().find(|j| &j.id == eid) {
                            for &(z, x, y) in p {
                                occ_nets[idx(z, x, y)].insert(j.net.clone());
                            }
                        }
                    }
                }
            }

            // Evaluate exact 2x-nm physical witnesses!
            let witnesses = paths_to_witnesses(&cur_paths);
            let cell_ov = compute_cell_component_overflow(&witnesses, spec.origin_nm, spec.pitch_nm);

            // Snapshot heatmap before history update & update history once per round
            latest_heat_cells.clear();
            let mut cur_hot_cells = BTreeSet::new();
            for z in 0..nz {
                let layer_id = spec.layers[z];
                for y in 0..spec.height {
                    for x in 0..spec.width {
                        let ci = idx(z, x, y);
                        // Combine grid cell sharing overflow and exact witness overflow
                        let grid_ov = occ_nets[ci].len().saturating_sub(1) as u16;
                        let wit_ov = cell_ov.get(&(layer_id, x as i64, y as i64)).copied().unwrap_or(0);
                        let ov = grid_ov.max(wit_ov);
                        if ov > 0 {
                            cur_hot_cells.insert((layer_id, x as i64, y as i64));
                            age[ci] = age[ci].saturating_add(1);
                        } else {
                            age[ci] = 0;
                        }
                        let decayed = ((history[ci] as u16) * tier.rho_num8) / 8;
                        let inc = tier.hist_gain_b.saturating_mul(ov.min(4));
                        history[ci] = decayed.saturating_add(inc).min(255) as u8;
                        if ov > 0 || history[ci] > 0 {
                            latest_heat_cells.insert((z as u8, y as u32, x as u32), (ov, history[ci], age[ci]));
                        }
                    }
                }
            }

            // If 0 exact witnesses, accept immediately if previous best had witnesses OR strictly better score!
            if witnesses.is_empty() {
                let sc = measure_solution(&cur_paths);
                if best_witness_count > 0 || sc < best_score {
                    best_score = sc;
                    best_witness_count = 0;
                    best_paths = cur_paths.clone();
                }
                if best_score.0 == 0 && best_witness_count == 0 {
                    break;
                }
            }

            // Update 16-bucket offline scheduler for next round
            let improved = witnesses.len() < prev_witness_count;
            let strictly_worse = prev_witness_count != usize::MAX && witnesses.len() > prev_witness_count;
            if improved {
                stagnant_rounds = 0;
            } else {
                stagnant_rounds = stagnant_rounds.saturating_add(1);
            }
            let inter = cur_hot_cells.intersection(&prev_hot_cells).count();
            let uni = cur_hot_cells.union(&prev_hot_cells).count();
            let high_jaccard = uni > 0 && (inter * 2 >= uni);
            let low_budget = (k + 1) * 10 >= max_rounds * 7;
            tier = scheduler.step_v2(
                stagnant_rounds >= 2,
                high_jaccard,
                false,
                low_budget,
                improved,
                strictly_worse,
            );
            prev_witness_count = witnesses.len();
            prev_hot_cells = cur_hot_cells;
            a_base_q8 = ((a_base_q8 as u64 * 3) / 2).min(64 * 256) as u32;
        }
    }

    let final_witnesses = paths_to_witnesses(&best_paths);
    let unresolved: Vec<String> = jobs
        .iter()
        .filter(|j| !best_paths.contains_key(&j.id))
        .map(|j| j.id.clone())
        .collect();
    let (_, total_vias, total_steps) = measure_solution(&best_paths);
    let heatmap = CongestionHeatmapV2::encode_rle(
        spec.origin_nm,
        spec.pitch_nm,
        [nz as u32, spec.height as u32, spec.width as u32],
        spec.layers.clone(),
        rounds_used as u16,
        &latest_heat_cells,
    );

    PfSolution {
        paths: best_paths,
        unresolved,
        rounds_used,
        total_vias,
        total_steps,
        witnesses_in_final: final_witnesses.len(),
        heatmap,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_trace(id: u32, net: &str, ax: i64, ay: i64, bx: i64, by: i64, w: i64) -> TracePrimitive {
        TracePrimitive {
            prim_id: id,
            edge_id: format!("e{}", id),
            group_id: format!("g{}", id),
            net: net.into(),
            layer: 1,
            width_nm: w,
            a: PointNm { x_nm: ax, y_nm: ay },
            b: PointNm { x_nm: bx, y_nm: by },
        }
    }

    #[test]
    fn exact_2x_nm_sweep_no_false_positive_1_5d_and_catches_x_cross_and_order_invariant() {
        // Track width = 200_000 nm, clearance = 150_000 nm -> min center-to-center = 350_000 nm (d)
        // Two parallel tracks separated by 1.5*d = 525_000 nm (or exact d = 350_000 nm) are 100% LEGAL!
        let a = mk_trace(1, "A", 0, 0, 2_000_000, 0, 200_000);
        let b_15d = mk_trace(2, "B", 0, 525_000, 2_000_000, 525_000, 200_000);
        let b_exact = mk_trace(3, "B", 0, 350_000, 2_000_000, 350_000, 200_000);
        let b_1nm_short = mk_trace(4, "B", 0, 349_999, 2_000_000, 349_999, 200_000);

        assert!(check_segment_pair_violation_2x(&a, &b_15d, 150_000).is_none());
        assert!(check_segment_pair_violation_2x(&a, &b_exact, 150_000).is_none());
        assert!(check_segment_pair_violation_2x(&a, &b_1nm_short, 150_000).is_some());

        // Diagonal 45° X-crossing with NO shared endpoints or integer grid cell centers: MUST be caught!
        let x1 = mk_trace(10, "X1", 0, 0, 1_000_000, 1_000_000, 200_000);
        let x2 = mk_trace(11, "X2", 0, 1_000_000, 1_000_000, 0, 200_000);
        let cross = check_segment_pair_violation_2x(&x1, &x2, 150_000).expect("must catch X crossing");
        assert_eq!(cross.1, 0);
        assert_eq!(cross.0, PointNm { x_nm: 500_000, y_nm: 500_000 });

        // Order-invariance check: A/B/B vs B/B/A produce identical witness counts & overflow!
        let b1 = mk_trace(20, "B", 0, 200_000, 1_000_000, 200_000, 200_000);
        let b2 = mk_trace(21, "B", 1_000_000, 200_000, 2_000_000, 200_000, 200_000);
        let w_abb = build_exact_conflict_witnesses(&[a.clone(), b1.clone(), b2.clone()], &[], 150_000);
        let w_bba = build_exact_conflict_witnesses(&[b1, b2, a], &[], 150_000);
        assert_eq!(w_abb.len(), w_bba.len());
        let ov1 = compute_cell_component_overflow(&w_abb, PointNm { x_nm: 0, y_nm: 0 }, 500_000);
        let ov2 = compute_cell_component_overflow(&w_bba, PointNm { x_nm: 0, y_nm: 0 }, 500_000);
        assert_eq!(ov1, ov2);
    }

    #[test]
    fn independent_conflict_components_do_not_merge_into_4way_overflow() {
        // Two disjoint conflict pairs (A-B and C-D) landing in the SAME 1mm cell -> max component size 2 -> overflow 1 (NOT 3!)
        let a = mk_trace(1, "A", 100_000, 100_000, 200_000, 100_000, 100_000);
        let b = mk_trace(2, "B", 100_000, 120_000, 200_000, 120_000, 100_000);
        let c = mk_trace(3, "C", 700_000, 700_000, 800_000, 700_000, 100_000);
        let d = mk_trace(4, "D", 700_000, 720_000, 800_000, 720_000, 100_000);
        let wits = build_exact_conflict_witnesses(&[a, b, c, d], &[], 100_000);
        assert_eq!(wits.len(), 2);
        let ov = compute_cell_component_overflow(&wits, PointNm { x_nm: 0, y_nm: 0 }, 1_000_000);
        assert_eq!(ov.get(&(1, 0, 0)), Some(&1u16), "disjoint A-B and C-D must give overflow=1, not 3");
    }

    #[test]
    fn pathfinder_8round_resolves_deadlocked_corridor_where_static_order_fails() {
        // Classic single-layer PathFinder trap:
        // Width=9, Height=7, single layer, NO vias.
        // Net N1 (priority 10, routed FIRST): (2,1) -> (2,5) — its shortest path is straight vertical x=2!
        // Net N2 (priority 1, routed SECOND): (0,3) -> (8,3) — needs to cross x=2 at y=3, and there is a
        // vertical wall at x=2 for y=0 and y=6, EXCEPT x=2,y=3 is the ONLY horizontal gate!
        // Static order lets N1 take (2,1)->(2,2)->(2,3)->(2,4)->(2,5), sealing the ONLY gate (2,3) so N2 fails!
        // PathFinder negotiated congestion lets N2 share (2,3), accumulates history penalty on (2,3),
        // and pushes N1 to detour around x=3..4 so BOTH N1 and N2 succeed with 0 real conflicts!
        let mut blocked = BTreeSet::new();
        for y in 0..7 {
            if y != 3 {
                // Wall along x=4 with single narrow gate at (4,3)
                blocked.insert((0, 4, y));
            }
        }
        // Also narrow walls so N1's shortest route passes directly through (4,3) while detour via x=3..5 fails,
        // wait: make the horizontal barrier at y=3? Better: vertical wall at x=4 with gate at (4,3),
        // N1 goes (3,2) -> (5,4) (shortest passes through (4,3) OR (4,2)? Wait: wall at x=4 blocks all y!=3,
        // so both nets must NOT share same single gate! Instead put TWO gates at (4,2) and (4,4):
        // N1 goes (3,2)->(5,2) (uses gate (4,2)); NO, make N1 go (2,2)->(6,2) with gate at (4,2) and (4,4),
        // and N2 go (3,2)->(5,2) confined to y=2! Then N1 steals (4,2) first and blocks N2,
        // while PathFinder pushes N1 through (4,4) so BOTH succeed!
        blocked.clear();
        for y in 0..7 {
            if y != 2 && y != 4 {
                blocked.insert((0, 4, y));
            }
        }
        // Confine N2 to y=2 between x=3 and x=5 by blocking (3,1),(3,3),(5,1),(5,3)
        blocked.insert((0, 3, 1));
        blocked.insert((0, 3, 3));
        blocked.insert((0, 5, 1));
        blocked.insert((0, 5, 3));
        // Put N2 start/goal at (3,2)->(5,2), N1 start/goal at (1,2)->(7,2)
        // Wait: N1 must NOT touch (3,2) or (5,2) when detouring via y=4!
        // Start N1 at (1,2) -> (7,2); shortest path is straight y=2 passing through (3,2),(4,2),(5,2),
        // stealing N2's ONLY possible path (3,2)->(4,2)->(5,2)!
        // Let's block (3,2) and (5,2) as N2's own pads? No, in PfNetJob start/goal aren't pre-blocked,
        // so start N1 at (2,2)->(6,2) while N2 is (3,2)->(5,2) — N1's shortest path runs right over (3,2),(4,2),(5,2)!
        // Even cleaner: N2 is at (4,1)->(4,3) passing through ONLY cell (4,2)!
        blocked.clear();
        // Horizontal wall at y=2 except gates at x=2 and x=6
        for x in 0..9 {
            if x != 2 && x != 6 {
                blocked.insert((0, x, 2));
            }
        }
        // Confine N2 to x=2 across y=2: block (1,1),(3,1),(1,3),(3,3) -> N2 (2,1)->(2,3) MUST use (2,2)!
        blocked.insert((0, 1, 1));
        blocked.insert((0, 3, 1));
        blocked.insert((0, 1, 3));
        blocked.insert((0, 3, 3));

        let spec = PfGridSpec {
            layers: vec![1],
            width: 9,
            height: 5,
            origin_nm: PointNm { x_nm: 0, y_nm: 0 },
            pitch_nm: 500_000,
            track_width_nm: 200_000,
            clearance_nm: 150_000,
            allow_vias: false,
            blocked_cells: blocked,
        };
        let jobs = vec![
            // N1 routed FIRST (higher priority): starts at (2,0) -> (2,4), shortest path uses gate (2,2),
            // which is N2's ONLY gate! N1 can detour through gate (6,2)!
            PfNetJob {
                id: "N1_edge".into(),
                group_id: "g1".into(),
                net: "N1".into(),
                start: (0, 2, 0),
                goal: (0, 2, 4),
                priority: 20,
            },
            // N2 routed SECOND: confined to (2,1) -> (2,3), ONLY feasible cell at y=2 is (2,2)!
            PfNetJob {
                id: "N2_edge".into(),
                group_id: "g2".into(),
                net: "N2".into(),
                start: (0, 2, 1),
                goal: (0, 2, 3),
                priority: 1,
            },
        ];

        // 0 negotiation rounds (static seed only): N1 steals (2,2), N2 MUST fail (only 1/2 routed)
        let static_res = solve_pathfinder_negotiated(&spec, &jobs, 0);
        assert_eq!(static_res.unresolved.len(), 1, "static seed must trap N2 when N1 steals gate (2,2)");
        // 8-round PathFinder negotiated congestion: pushes N1 through x=6 so BOTH succeed with 0 conflicts!
        let full_res = solve_pathfinder_negotiated(&spec, &jobs, 8);
        assert_eq!(full_res.unresolved.len(), 0, "PathFinder must detour N1 via x=6 so both N1 and N2 succeed!");
        assert_eq!(full_res.witnesses_in_final, 0, "final delivered snapshot must have 0 exact 2x-nm conflicts!");
        assert!(full_res.rounds_used >= 1);
    }

    #[test]
    fn congestion_heatmap_v2_rle_roundtrip_100_percent_exact() {
        let mut cells = BTreeMap::new();
        for z in 0..2u8 {
            for y in 0..10u32 {
                for x in 0..12u32 {
                    if (x + y + z as u32) % 3 != 0 {
                        let ov = ((x / 3) % 3) as u16;
                        let hist = ((y * 7 + (x / 2)) % 64) as u8;
                        let age = ((y + z as u32) % 4) as u8;
                        if ov > 0 || hist > 0 || age > 0 {
                            cells.insert((z, y, x), (ov, hist, age));
                        }
                    }
                }
            }
        }
        let hm = CongestionHeatmapV2::encode_rle(
            PointNm { x_nm: 0, y_nm: 0 },
            50_000,
            [2, 10, 12],
            vec![1, 2],
            5,
            &cells,
        );
        assert!(hm.runs.len() < cells.len(), "RLE should compress contiguous identical runs");
        let decoded = hm.decode_rle();
        assert_eq!(decoded, cells, "RLE decode must match original sparse map bit-for-bit");
    }

    #[test]
    fn through_hole_via_1_to_2_catches_inner_layer_15_trace_collision_on_4layer_stackup() {
        // EasyEDA Pro 4-layer stackup `[1, 15, 16, 2]`: numeric 1..=2 previously missed Inner1 (15)!
        let stackup = vec![1, 15, 16, 2];
        let v = ViaPrimitive {
            prim_id: 1,
            edge_id: "V_EDGE".into(),
            group_id: "NA".into(),
            net: "NA".into(),
            center: PointNm { x_nm: 1_000_000, y_nm: 1_000_000 },
            diameter_nm: 450_000,
            layer_min: 1,
            layer_max: 2,
            layers: stackup.clone(),
        };
        let inner_trace = TracePrimitive {
            prim_id: 2,
            edge_id: "INNER15".into(),
            group_id: "NB".into(),
            net: "NB".into(),
            layer: 15,
            width_nm: 200_000,
            a: PointNm { x_nm: 0, y_nm: 1_100_000 },
            b: PointNm { x_nm: 2_000_000, y_nm: 1_100_000 },
        };
        let w = build_exact_conflict_witnesses(&[inner_trace.clone()], &[v.clone()], 150_000);
        assert_eq!(w.len(), 1, "1->2 THT via MUST catch Inner1 (L15) trace collision!");
        assert_eq!(w[0].layer, 15);

        let ver = verify_final_copper_spatial(&stackup, &[inner_trace], &[v], &[], &[], 150_000, 2, 2);
        assert!(ver.complete);
        assert_eq!(ver.conflicts, Some(1));
        assert!(!ver.spacing_pass);
    }

    #[test]
    fn spatial_bucket_verifier_matches_exact_qfn_boundary_rect_corner_and_bruteforce() {
        // 1) Codex QFN 0.40mm pitch exact boundary checks (c = 152_000 nm):
        //    248_000 / 248_000 at 400_000 pitch -> equal boundary (400_000 == 248_000 + 152_000) -> PASS
        //    248_001 / 248_000 at 400_000 pitch -> 0.5 nm violation -> REJECT!
        let mk_t = |id: u32, net: &str, x: i64, w: i64| TracePrimitive {
            prim_id: id,
            edge_id: format!("E{id}"),
            group_id: net.into(),
            net: net.into(),
            layer: 1,
            width_nm: w,
            a: PointNm { x_nm: x, y_nm: 0 },
            b: PointNm { x_nm: x, y_nm: 1_000_000 },
        };
        let v_eq = verify_final_copper_spatial(&[1], &[mk_t(1, "A", 0, 248_000), mk_t(2, "B", 400_000, 248_000)], &[], &[], &[], 152_000, 2, 2);
        assert_eq!(v_eq.conflicts, Some(0));
        let v_half_nm = verify_final_copper_spatial(&[1], &[mk_t(1, "A", 0, 248_001), mk_t(2, "B", 400_000, 248_000)], &[], &[], &[], 152_000, 2, 2);
        assert_eq!(v_half_nm.conflicts, Some(1), "0.5 nm violation must be rejected in exact 2x-nm math!");

        // 2) Exact rounded-corner rect check: corner at (0,0), trace endpoint at (200_000, 200_000),
        //    w=254_000, c=152_000 -> required = 279_000, actual = sqrt(2)*200_000 ≈ 282_843 > 279_000 -> PASS!
        let corner_trace = TracePrimitive {
            prim_id: 10, edge_id: "CT".into(), group_id: "A".into(), net: "A".into(),
            layer: 1, width_nm: 254_000,
            a: PointNm { x_nm: 200_000, y_nm: 200_000 },
            b: PointNm { x_nm: 1_000_000, y_nm: 200_000 },
        };
        let pad_rect = BoundsNm { min_x_nm: -200_000, min_y_nm: -200_000, max_x_nm: 0, max_y_nm: 0 };
        assert!(check_segment_rect_violation_2x(&corner_trace, pad_rect, "B", 152_000).is_none());

        // 3) Spatial bucket broad-phase vs naive O(N^2) brute-force exact equivalence on 200 negative/positive traces
        let mut seed: u64 = 261108175;
        let mut next_r = |n: u64| -> i64 {
            seed = (seed.wrapping_mul(1664525).wrapping_add(1013904223)) & 0xFFFF_FFFF;
            (seed % n) as i64
        };
        let mut traces = Vec::new();
        for i in 0..200u32 {
            let x = next_r(12_000_001) - 6_000_000;
            let y = next_r(12_000_001) - 6_000_000;
            let len = next_r(1_500_001) + 100_000;
            let dx = next_r(3) - 1;
            let dy = if dx == 0 { 1 } else { next_r(3) - 1 };
            let layer = [1, 15, 16, 2][next_r(4) as usize];
            let net = format!("N{}", next_r(12));
            traces.push(TracePrimitive {
                prim_id: i + 1,
                edge_id: format!("E{i}"),
                group_id: net.clone(),
                net,
                layer,
                width_nm: 200_000,
                a: PointNm { x_nm: x, y_nm: y },
                b: PointNm { x_nm: x + len * dx, y_nm: y + len * dy },
            });
        }
        let naive = build_exact_conflict_witnesses(&traces, &[], 150_000);
        let spatial = verify_final_copper_spatial(&[1, 15, 16, 2], &traces, &[], &[], &[], 150_000, 200, 200);
        assert!(spatial.complete);
        assert_eq!(spatial.conflicts, Some(naive.len() as u64), "spatial bucket conflict count MUST match naive O(N^2) bit-for-bit!");
    }

    #[test]
    fn congestion_rle4_preserves_4_channels_including_endpoint_seed() {
        let mut cells4 = BTreeMap::new();
        cells4.insert((0u8, 5u32, 10u32), (0u16, 0u8, 0u8, 2u8)); // pure endpoint_seed
        cells4.insert((0u8, 5u32, 11u32), (0u16, 0u8, 0u8, 2u8));
        cells4.insert((0u8, 5u32, 12u32), (2u16, 24u8, 3u8, 0u8)); // real overflow
        let hm = CongestionHeatmapV2::encode_rle4(
            PointNm { x_nm: 0, y_nm: 0 },
            100_000,
            [1, 20, 20],
            vec![1],
            4,
            &cells4,
        );
        assert_eq!(hm.runs.len(), 2);
        assert_eq!(hm.runs[0].endpoint_seed, 2);
        assert_eq!(hm.runs[0].overflow, 0);
        assert_eq!(hm.runs[1].overflow, 2);
        assert_eq!(hm.decode_rle4(), cells4);
    }

    #[test]
    fn offline_schedule_table_reaches_jam_and_migrating_and_rolls_back_on_strict_degradation() {
        // 1) High-Jaccard stagnation reaches PersistentJam and survives flat (equal) trial rounds
        let mut sched = OfflineScheduleTable::default();
        sched.step_v2(false, true, false, false, false, false);
        assert_eq!(sched.cur_tier, ScheduleTier::Normal);
        // Flat stagnation triggers PersistentJam (was previously deadlocked at Normal!)
        sched.step_v2(true, true, false, false, false, false);
        assert_eq!(sched.cur_tier, ScheduleTier::PersistentJam);
        assert_eq!(sched.trial_rounds_run, 0);
        // 2 flat rounds during trial do NOT falsely roll back to Normal
        sched.step_v2(true, true, false, false, false, false);
        assert_eq!(sched.cur_tier, ScheduleTier::PersistentJam);
        assert_eq!(sched.trial_rounds_run, 1);
        sched.step_v2(true, true, false, false, false, false);
        assert_eq!(sched.cur_tier, ScheduleTier::PersistentJam);
        assert_eq!(sched.trial_rounds_run, 2);
        // Switching directly from PersistentJam to Migrating transitions cleanly via Normal
        sched.step_v2(true, false, false, false, false, false);
        assert_eq!(sched.cur_tier, ScheduleTier::Normal);
        // Next low-Jaccard stagnation enters Migrating
        sched.step_v2(true, false, false, false, false, false);
        assert_eq!(sched.cur_tier, ScheduleTier::Migrating);
        // 2 strictly worse trial rounds roll back to Normal
        sched.step_v2(true, false, false, false, false, true);
        assert_eq!(sched.cur_tier, ScheduleTier::Migrating);
        sched.step_v2(true, false, false, false, false, true);
        assert_eq!(sched.cur_tier, ScheduleTier::Normal);
    }

    #[test]
    fn pathfinder_seed_with_physical_sweep_witness_triggers_negotiation_loop() {
        // Pitch = 200um, width = 200um, clearance = 200um => adjacent grid tracks (1 cell = 200um center-to-center)
        // violate 2x-nm sweep clearance (need 400um center-to-center = 2 cells)!
        // Seed pass routes both straight on y=1 and y=2 (0 unresolved, but physical witness > 0).
        // V3.2 fix MUST enter the negotiation loop rather than returning the dirty seed at rounds_used == 0!
        let spec = PfGridSpec {
            origin_nm: PointNm { x_nm: 0, y_nm: 0 },
            pitch_nm: 200_000,
            width: 8,
            height: 6,
            layers: vec![1],
            allow_vias: false,
            track_width_nm: 200_000,
            clearance_nm: 200_000,
            blocked_cells: BTreeSet::new(),
        };
        let jobs = vec![
            PfNetJob {
                id: "J1".to_string(),
                group_id: "N1".to_string(),
                net: "N1".to_string(),
                priority: 10,
                start: (0, 1, 2),
                goal: (0, 6, 2),
            },
            PfNetJob {
                id: "J2".to_string(),
                group_id: "N2".to_string(),
                net: "N2".to_string(),
                priority: 10,
                start: (0, 1, 3),
                goal: (0, 6, 3),
            },
        ];
        let sol = solve_pathfinder_negotiated(&spec, &jobs, 4);
        assert!(
            sol.rounds_used >= 1,
            "seed with physical sweep conflict MUST enter negotiation loop instead of returning at round 0"
        );
    }
}
