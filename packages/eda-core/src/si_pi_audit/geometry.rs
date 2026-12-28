use crate::PointNm;

/// Unified 5-state physical audit verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Unknown,
    Na,
    Waived,
}

/// Evaluation phase of the audited design.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditPhase {
    Netlist,
    Placement,
    Routed,
}

/// Structured machine-verifiable audit finding.
#[derive(Debug, Clone, PartialEq)]
pub struct AuditFinding {
    pub rule_id: String,
    pub phase: AuditPhase,
    pub status: Verdict,
    pub observed_lo: Option<f64>,
    pub observed_hi: Option<f64>,
    pub limit: Option<f64>,
    pub unit: String,
    pub entity_ids: Vec<String>,
    pub witness: String,
    pub missing: Vec<String>,
}

/// Interval-safe upper-bound verdict (`hi <= max -> Pass`, `lo > max -> Fail`, straddling/missing -> `Unknown`).
#[inline]
pub fn verdict_upper_bound_u128(range: Option<(u128, u128)>, max: u128) -> Verdict {
    match range {
        Some((lo, hi)) if lo <= hi && hi <= max => Verdict::Pass,
        Some((lo, hi)) if lo <= hi && lo > max => Verdict::Fail,
        _ => Verdict::Unknown,
    }
}

/// Interval-safe lower-bound verdict (`lo >= min -> Pass`, `hi < min -> Fail`, straddling/missing -> `Unknown`).
#[inline]
pub fn verdict_lower_bound_f64(range: Option<(f64, f64)>, min: f64) -> Verdict {
    match range {
        Some((lo, hi)) if lo.is_finite() && hi.is_finite() && lo <= hi && lo >= min => Verdict::Pass,
        Some((lo, hi)) if lo.is_finite() && hi.is_finite() && lo <= hi && hi < min => Verdict::Fail,
        _ => Verdict::Unknown,
    }
}

/// Exact twice signed area `|2 * Area|` of a closed 2D polygon in `nm^2` using checked `i128` arithmetic.
/// Returns `None` on `< 3` vertices or arithmetic overflow.
pub fn area2_nm2(poly: &[PointNm]) -> Option<u128> {
    if poly.len() < 3 {
        return None;
    }
    let mut sum: i128 = 0;
    for i in 0..poly.len() {
        let p = poly[i];
        let q = poly[(i + 1) % poly.len()];
        let a = i128::from(p.x_nm).checked_mul(i128::from(q.y_nm))?;
        let b = i128::from(p.y_nm).checked_mul(i128::from(q.x_nm))?;
        let term = a.checked_sub(b)?;
        sum = sum.checked_add(term)?;
    }
    Some(sum.unsigned_abs())
}

#[inline]
fn orient_i128(a: PointNm, b: PointNm, c: PointNm) -> Option<i128> {
    let x1 = i128::from(b.x_nm).checked_sub(i128::from(a.x_nm))?;
    let y1 = i128::from(b.y_nm).checked_sub(i128::from(a.y_nm))?;
    let x2 = i128::from(c.x_nm).checked_sub(i128::from(a.x_nm))?;
    let y2 = i128::from(c.y_nm).checked_sub(i128::from(a.y_nm))?;
    x1.checked_mul(y2)?.checked_sub(y1.checked_mul(x2)?)
}

fn on_segment(a: PointNm, b: PointNm, p: PointNm) -> bool {
    orient_i128(a, b, p) == Some(0)
        && p.x_nm >= a.x_nm.min(b.x_nm)
        && p.x_nm <= a.x_nm.max(b.x_nm)
        && p.y_nm >= a.y_nm.min(b.y_nm)
        && p.y_nm <= a.y_nm.max(b.y_nm)
}

fn segments_intersect_closed(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> bool {
    let (Some(o1), Some(o2), Some(o3), Some(o4)) = (
        orient_i128(a, b, c),
        orient_i128(a, b, d),
        orient_i128(c, d, a),
        orient_i128(c, d, b),
    ) else {
        return true; // Conservative on overflow
    };
    if ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)) {
        return true;
    }
    if o1 == 0 && on_segment(a, b, c) {
        return true;
    }
    if o2 == 0 && on_segment(a, b, d) {
        return true;
    }
    if o3 == 0 && on_segment(c, d, a) {
        return true;
    }
    if o4 == 0 && on_segment(c, d, b) {
        return true;
    }
    false
}

/// Detect whether a closed polygon self-intersects (including non-adjacent edge touches or figure-8 crossings).
pub fn polygon_self_intersects(poly: &[PointNm]) -> bool {
    let n = poly.len();
    if n < 4 {
        return false;
    }
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        for j in (i + 2)..n {
            if i == 0 && j == n - 1 {
                continue; // adjacent closing edges share vertex 0
            }
            let c = poly[j];
            let d = poly[(j + 1) % n];
            if segments_intersect_closed(a, b, c, d) {
                return true;
            }
        }
    }
    false
}

/// Exact integer winding number of a closed polygon around point `p`.
/// Returns `0` if outside; `|w| == 1` for a simple loop enclosing `p`.
pub fn winding_number(p: PointNm, poly: &[PointNm]) -> i32 {
    let n = poly.len();
    if n < 3 {
        return 0;
    }
    let mut wn = 0i32;
    for i in 0..n {
        let a = poly[i];
        let b = poly[(i + 1) % n];
        if a.y_nm <= p.y_nm {
            if b.y_nm > p.y_nm {
                if orient_i128(a, b, p).unwrap_or(0) > 0 {
                    wn += 1;
                }
            }
        } else if b.y_nm <= p.y_nm {
            if orient_i128(a, b, p).unwrap_or(0) < 0 {
                wn -= 1;
            }
        }
    }
    wn
}

/// 3D point in nanometres (z = stackup height in nm).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point3Nm {
    pub x_nm: i64,
    pub y_nm: i64,
    pub z_nm: i64,
}

/// 3D fan-triangulation area proxy `A_fan = 0.5 * sum ||(p_i - Q) x (p_{i+1} - Q)||` in `mm^2`.
/// Matches `area2_nm2 / 2` for simple coplanar convex loops and captures vertical Z-stackup loop area.
pub fn fan_area_3d_mm2(loop_pts: &[Point3Nm]) -> Option<f64> {
    if loop_pts.len() < 3 {
        return None;
    }
    let q = loop_pts[0];
    let mut sum_mm2 = 0.0f64;
    for i in 1..(loop_pts.len() - 1) {
        let a = loop_pts[i];
        let b = loop_pts[i + 1];
        let ux = (a.x_nm - q.x_nm) as f64 * 1e-6;
        let uy = (a.y_nm - q.y_nm) as f64 * 1e-6;
        let uz = (a.z_nm - q.z_nm) as f64 * 1e-6;
        let vx = (b.x_nm - q.x_nm) as f64 * 1e-6;
        let vy = (b.y_nm - q.y_nm) as f64 * 1e-6;
        let vz = (b.z_nm - q.z_nm) as f64 * 1e-6;
        let cx = uy * vz - uz * vy;
        let cy = uz * vx - ux * vz;
        let cz = ux * vy - uy * vx;
        let norm = (cx * cx + cy * cy + cz * cz).sqrt();
        if !norm.is_finite() {
            return None;
        }
        sum_mm2 += 0.5 * norm;
    }
    Some(sum_mm2)
}

#[inline]
pub(super) fn dist_mm(a: PointNm, b: PointNm) -> f64 {
    let dx = (a.x_nm - b.x_nm) as f64 * 1e-6;
    let dy = (a.y_nm - b.y_nm) as f64 * 1e-6;
    (dx * dx + dy * dy).sqrt()
}

/// Minimum Euclidean distance in mm between two 2D segments `[a, b]` and `[c, d]`.
pub(super) fn segment_segment_dist_mm(a: PointNm, b: PointNm, c: PointNm, d: PointNm) -> f64 {
    if segments_intersect_closed(a, b, c, d) {
        return 0.0;
    }
    let pt_seg = |p: PointNm, s0: PointNm, s1: PointNm| -> f64 {
        let vx = (s1.x_nm - s0.x_nm) as f64 * 1e-6;
        let vy = (s1.y_nm - s0.y_nm) as f64 * 1e-6;
        let wx = (p.x_nm - s0.x_nm) as f64 * 1e-6;
        let wy = (p.y_nm - s0.y_nm) as f64 * 1e-6;
        let l2 = vx * vx + vy * vy;
        if l2 <= 1e-18 {
            return (wx * wx + wy * wy).sqrt();
        }
        let t = ((wx * vx + wy * vy) / l2).clamp(0.0, 1.0);
        let dx = wx - t * vx;
        let dy = wy - t * vy;
        (dx * dx + dy * dy).sqrt()
    };
    pt_seg(a, c, d)
        .min(pt_seg(b, c, d))
        .min(pt_seg(c, a, b))
        .min(pt_seg(d, a, b))
}
