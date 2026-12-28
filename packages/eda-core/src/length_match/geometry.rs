use super::types::{TuneReject, TuningZone};
use crate::pathfinder::{
    check_segment_pair_violation_2x, check_segment_rect_violation_2x, TracePrimitive,
};
use crate::{BoundsNm, PointNm};

/// Exact integer floor square root on `u128`.
#[inline]
pub(super) fn isqrt_floor_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros()).div_ceil(2));
    loop {
        let next = (x + n / x) >> 1;
        if next >= x {
            return x;
        }
        x = next;
    }
}

/// Exact conservative integer `[lo, hi]` nm arc-length bounds for a polyline using `i128`.
pub fn polyline_length_bounds_nm(pts: &[PointNm]) -> (i128, i128) {
    let mut lo: i128 = 0;
    let mut hi: i128 = 0;
    for w in pts.windows(2) {
        let dx = i128::from(w[1].x_nm) - i128::from(w[0].x_nm);
        let dy = i128::from(w[1].y_nm) - i128::from(w[0].y_nm);
        let sq = (dx * dx + dy * dy) as u128;
        let r = isqrt_floor_u128(sq);
        lo += r as i128;
        hi += if r * r == sq { r as i128 } else { (r + 1) as i128 };
    }
    (lo, hi)
}

pub(super) fn polyline_length_mm(pts: &[PointNm]) -> f64 {
    pts.windows(2)
        .map(|w| {
            let dx = (w[1].x_nm - w[0].x_nm) as f64 * 1e-6;
            let dy = (w[1].y_nm - w[0].y_nm) as f64 * 1e-6;
            (dx * dx + dy * dy).sqrt()
        })
        .sum()
}

pub(super) fn dedup_polyline(pts: Vec<PointNm>) -> Vec<PointNm> {
    let mut out: Vec<PointNm> = Vec::with_capacity(pts.len());
    for p in pts {
        if out.last().copied() != Some(p) {
            out.push(p);
        }
    }
    out
}

pub(super) fn polyline_to_traces(pts: &[PointNm], net: &str, layer: i32, width_nm: i64) -> Vec<TracePrimitive> {
    pts.windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] != w[1])
        .map(|(idx, w)| TracePrimitive {
            prim_id: (idx + 1) as u32,
            edge_id: format!("{net}_{idx}"),
            group_id: net.to_string(),
            net: net.to_string(),
            layer,
            width_nm,
            a: w[0],
            b: w[1],
        })
        .collect()
}

/// Independent 2×nm check for:
/// 1) every point staying inside `zone.bounds` with half-width inset,
/// 2) every segment clearing every obstacle rectangle (`zone.obstacle_clearance_nm`),
/// 3) every non-adjacent same-net segment pair (`j >= i + 2`) clearing `zone.self_gap_nm`!
pub fn verify_polyline_geometry_2x(pts: &[PointNm], zone: &TuningZone) -> Result<(), TuneReject> {
    if pts.len() < 2 {
        return Err(TuneReject::InvalidGeometry("polyline has < 2 points".into()));
    }
    let hw = zone.width_nm / 2;
    for p in pts {
        if p.x_nm - hw < zone.bounds.min_x_nm
            || p.x_nm + hw > zone.bounds.max_x_nm
            || p.y_nm - hw < zone.bounds.min_y_nm
            || p.y_nm + hw > zone.bounds.max_y_nm
        {
            return Err(TuneReject::ClearanceViolation);
        }
    }
    let traces = polyline_to_traces(pts, "__MEANDER", zone.layer, zone.width_nm);
    // Obstacle checks
    for t in &traces {
        for (oi, &obs) in zone.obstacles.iter().enumerate() {
            if check_segment_rect_violation_2x(
                t,
                obs,
                &format!("__OBS_{oi}"),
                zone.obstacle_clearance_nm,
            )
            .is_some()
            {
                return Err(TuneReject::ClearanceViolation);
            }
        }
    }
    // Same-net non-adjacent self-spacing check:
    // Exempts ONLY:
    //   (1) direct shared-vertex neighbors (`j == i + 1`), AND
    //   (2) a single short 45-deg miter bridge (`j == i + 2`) forming a convex <=90° bend
    //       (`dot(dir_i, dir_j) >= 0` and intermediate bevel turns monotonically with `len(mid) <= width + self_gap`).
    // Any U-turn reversal (`dot < 0`) or non-miter fold-back is NEVER exempt and is caught strictly!
    let miter_bridge_limit = i128::from(zone.width_nm + zone.self_gap_nm);
    let miter_bridge_limit_sq = miter_bridge_limit * miter_bridge_limit;
    for i in 0..traces.len() {
        for j in (i + 2)..traces.len() {
            if j == i + 2 {
                let d_i = (
                    i128::from(traces[i].b.x_nm) - i128::from(traces[i].a.x_nm),
                    i128::from(traces[i].b.y_nm) - i128::from(traces[i].a.y_nm),
                );
                let d_m = (
                    i128::from(traces[i + 1].b.x_nm) - i128::from(traces[i + 1].a.x_nm),
                    i128::from(traces[i + 1].b.y_nm) - i128::from(traces[i + 1].a.y_nm),
                );
                let d_j = (
                    i128::from(traces[j].b.x_nm) - i128::from(traces[j].a.x_nm),
                    i128::from(traces[j].b.y_nm) - i128::from(traces[j].a.y_nm),
                );
                let mid_len_sq = d_m.0 * d_m.0 + d_m.1 * d_m.1;
                let dot_ij = d_i.0 * d_j.0 + d_i.1 * d_j.1;
                let dot_im = d_i.0 * d_m.0 + d_i.1 * d_m.1;
                let dot_mj = d_m.0 * d_j.0 + d_m.1 * d_j.1;
                if mid_len_sq <= miter_bridge_limit_sq && dot_ij >= 0 && dot_im > 0 && dot_mj > 0 {
                    continue;
                }
            }
            let mut ta = traces[i].clone();
            let mut tb = traces[j].clone();
            ta.net = "__SELF_A".into();
            tb.net = "__SELF_B".into();
            if check_segment_pair_violation_2x(&ta, &tb, zone.self_gap_nm).is_some() {
                return Err(TuneReject::SelfPinchViolation);
            }
        }
    }
    Ok(())
}

#[inline]
pub(super) fn swap_xy(p: PointNm) -> PointNm {
    PointNm { x_nm: p.y_nm, y_nm: p.x_nm }
}

fn swap_bounds(b: BoundsNm) -> BoundsNm {
    BoundsNm {
        min_x_nm: b.min_y_nm,
        min_y_nm: b.min_x_nm,
        max_x_nm: b.max_y_nm,
        max_y_nm: b.max_x_nm,
    }
}

pub(super) fn swap_zone(z: &TuningZone) -> TuningZone {
    TuningZone {
        bounds: swap_bounds(z.bounds),
        obstacles: z.obstacles.iter().copied().map(swap_bounds).collect(),
        ..z.clone()
    }
}
