use super::diagnose::{BusLane, InversionPair};
use super::types::{BusFrameSpec, BusPlanError, BusPlanRequest};
use crate::{BoundsNm, PointNm};
use std::collections::BTreeSet;

/// Exact Papi convex-order prefix validator for symmetric group reduced words.
/// `prefix` is a valid reduced-word prefix of `permutation` iff:
/// 1) `permutation` is a valid permutation of `0..K`,
/// 2) every pair `(i, j)` in `prefix` satisfies `i < j < K` and `permutation[i] > permutation[j]` (no duplicates),
/// 3) for every triple `0 <= i < j < m < K`:
///    - closed: `(i,j) in P && (j,m) in P => (i,m) in P`
///    - co-closed: `(i,m) in P => (i,j) in P || (j,m) in P`.
pub fn is_valid_inversion_prefix(prefix: &[InversionPair], permutation: &[usize]) -> bool {
    let k = permutation.len();
    let mut seen_perm = vec![false; k];
    for &v in permutation {
        if v >= k || seen_perm[v] {
            return false;
        }
        seen_perm[v] = true;
    }
    let mut pset = BTreeSet::new();
    for &p in prefix {
        if p.i >= p.j || p.j >= k || permutation[p.i] <= permutation[p.j] {
            return false;
        }
        if !pset.insert(p) {
            return false;
        }
    }
    for i in 0..k {
        for j in (i + 1)..k {
            for m in (j + 1)..k {
                let ij = pset.contains(&InversionPair { i, j });
                let jm = pset.contains(&InversionPair { i: j, j: m });
                let im = pset.contains(&InversionPair { i, j: m });
                if ij && jm && !im {
                    return false;
                }
                if im && !ij && !jm {
                    return false;
                }
            }
        }
    }
    true
}

#[inline]
fn isqrt_floor_u128(n: u128) -> u128 {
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

#[inline]
fn ceil_div_i64(a: i64, b: i64) -> i64 {
    debug_assert!(b > 0);
    let q = a / b;
    let r = a % b;
    if r > 0 { q + 1 } else { q }
}

#[inline]
pub(super) fn floor_div_i64(a: i64, b: i64) -> i64 {
    debug_assert!(b > 0);
    let q = a / b;
    let r = a % b;
    if r < 0 { q - 1 } else { q }
}

#[inline]
pub(super) fn ceil_grid(v: i64, g: i64) -> i64 {
    ceil_div_i64(v, g) * g
}

#[inline]
fn disk_hits_box(pt: PointNm, radius_nm: i64, b: BoundsNm) -> bool {
    let cx = pt.x_nm.clamp(b.min_x_nm, b.max_x_nm);
    let cy = pt.y_nm.clamp(b.min_y_nm, b.max_y_nm);
    let dx = i128::from(pt.x_nm) - i128::from(cx);
    let dy = i128::from(pt.y_nm) - i128::from(cy);
    let r = i128::from(radius_nm.max(0));
    dx * dx + dy * dy < r * r
}

#[derive(Debug, Clone)]
pub(super) struct NormalizedLane {
    pub(super) base: BusLane,
    pub(super) start_lidx: usize,
    pub(super) end_lidx: usize,
    pub(super) allowed_mask: u64,
    pub(super) needs_pol_swap: bool,
}

pub(super) fn slot_offsets_for_order(order: &[usize], lanes: &[NormalizedLane], frame: &BusFrameSpec) -> Vec<i64> {
    let mut offsets = vec![0i64; lanes.len()];
    let mut cur = 0i64;
    for (slot_idx, &lidx) in order.iter().enumerate() {
        if slot_idx > 0 {
            cur += frame.lane_pitch_nm;
        }
        if lanes[lidx].base.is_diff_pair {
            offsets[lidx] = cur + frame.pair_pitch_nm / 2;
            cur += frame.pair_pitch_nm;
        } else {
            offsets[lidx] = cur;
        }
    }
    offsets
}

fn diff_barrel_stagger_nm(frame: &BusFrameSpec, is_pol_swap: bool) -> i64 {
    let g = frame.router_grid_nm.max(1);
    let vv = i128::from(frame.via_center_gap_nm.max(1));
    let raw = if is_pol_swap {
        frame.via_center_gap_nm
    } else {
        let pp = i128::from(frame.pair_pitch_nm.max(0));
        if vv <= pp {
            0
        } else {
            let diff_sq = (vv * vv - pp * pp) as u128;
            let r = isqrt_floor_u128(diff_sq);
            let need = if r * r == diff_sq { r } else { r + 1 };
            need as i64
        }
    };
    ceil_grid(raw, g)
}

pub(super) fn via_barrel_points(
    frame: &BusFrameSpec,
    u_nm: i64,
    offset_nm: i64,
    is_diff_pair: bool,
    is_pol_swap: bool,
) -> Result<(PointNm, Vec<PointNm>, i64), BusPlanError> {
    let center = frame.axis.project_point(frame.origin, u_nm, offset_nm)?;
    if !is_diff_pair {
        return Ok((center, vec![center], 0));
    }
    let du = diff_barrel_stagger_nm(frame, is_pol_swap);
    let half_du = du / 2;
    if is_pol_swap {
        let p0 = frame.axis.project_point(frame.origin, u_nm - half_du, offset_nm)?;
        let p1 = frame.axis.project_point(frame.origin, u_nm + (du - half_du), offset_nm)?;
        Ok((center, vec![p0, p1], du))
    } else {
        let half_p = frame.pair_pitch_nm / 2;
        let p0 = frame.axis.project_point(frame.origin, u_nm - half_du, offset_nm - half_p)?;
        let p1 = frame.axis.project_point(frame.origin, u_nm + (du - half_du), offset_nm + (frame.pair_pitch_nm - half_p))?;
        Ok((center, vec![p0, p1], du))
    }
}

pub(super) fn via_position_clear_of_keepouts(
    barrels: &[PointNm],
    req: &BusPlanRequest,
) -> bool {
    let via_r = req.frame.via_diameter_nm / 2;
    let fixed_r = via_r + req.frame.clearance_nm;
    for &pt in barrels {
        for &kb in &req.transition.via_keepout {
            if disk_hits_box(pt, via_r, kb) {
                return false;
            }
        }
        for &(_, kb) in &req.fixed_keepouts {
            if disk_hits_box(pt, fixed_r, kb) {
                return false;
            }
        }
    }
    true
}

pub(super) fn interval_has_legal_via_u(
    u_lo: i64,
    u_hi: i64,
    offset_nm: i64,
    is_diff_pair: bool,
    req: &BusPlanRequest,
) -> bool {
    if u_lo > u_hi {
        return false;
    }
    let g = req.frame.grid_nm.max(1);
    let mut u = ceil_grid(u_lo, g);
    if u > u_hi {
        // Test endpoints directly when interval narrower than one planning grid step
        for cand in [u_lo, u_hi] {
            if let Ok((_, barrels, _)) = via_barrel_points(&req.frame, cand, offset_nm, is_diff_pair, false) {
                if via_position_clear_of_keepouts(&barrels, req) {
                    return true;
                }
            }
        }
        return false;
    }
    while u <= u_hi {
        if let Ok((_, barrels, _)) = via_barrel_points(&req.frame, u, offset_nm, is_diff_pair, false) {
            if via_position_clear_of_keepouts(&barrels, req) {
                return true;
            }
        }
        u += g;
    }
    false
}
