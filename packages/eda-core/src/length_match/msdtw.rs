use super::geometry::{dedup_polyline, isqrt_floor_u128};
use crate::PointNm;

// --- Pure `std` Integer MSDTW Differential Pair Centerline Matching (Fang–Guo Alg. 3, Eq. 17-18) ---

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MsdtwCenterlineResult {
    /// Matched `(pos_idx, neg_idx)` node pairs that survived multi-scale `dx^2 + dy^2 <= 2 * r^2` filtering.
    pub matched_pairs: Vec<(usize, usize)>,
    /// Integer centerline midpoints computed from matched connected components (Eq. 18).
    pub centerline_pts: Vec<PointNm>,
    /// Unmatched outlier node indices on `(pos_outliers, neg_outliers)`.
    pub outlier_indices: (Vec<usize>, Vec<usize>),
}

/// Pure-integer Multi-Scale Dynamic Time Warping (MSDTW) for decoupled differential pairs.
/// Zero floating point: distance uses `isqrt_floor_u128` and outlier rejection uses exact
/// `dx^2 + dy^2 > 2 * r^2` in `i128` across ascending DRA spacing rules `dra_rules_nm`.
pub fn msdtw_match_diff_pair_centerline(
    pos_pts: &[PointNm],
    neg_pts: &[PointNm],
    dra_rules_nm: &[i64],
) -> MsdtwCenterlineResult {
    let n = pos_pts.len();
    let m = neg_pts.len();
    if n == 0 || m == 0 {
        return MsdtwCenterlineResult {
            matched_pairs: vec![],
            centerline_pts: vec![],
            outlier_indices: ((0..n).collect(), (0..m).collect()),
        };
    }
    let mut rules: Vec<i64> = dra_rules_nm.iter().copied().filter(|&r| r > 0).collect();
    rules.sort_unstable();
    rules.dedup();
    if rules.is_empty() {
        rules.push(i64::MAX / 4);
    }

    let mut matched = vec![false; n];
    let mut matched_neg = vec![false; m];
    let mut pairs: Vec<(usize, usize)> = Vec::new();

    fn run_dtw_subrange(
        pos: &[PointNm],
        neg: &[PointNm],
        p_lo: usize,
        p_hi: usize,
        n_lo: usize,
        n_hi: usize,
        rule_r: i64,
    ) -> Vec<(usize, usize)> {
        let pn = p_hi - p_lo;
        let nn = n_hi - n_lo;
        if pn == 0 || nn == 0 {
            return vec![];
        }
        let inf = u128::MAX / 4;
        let mut dp = vec![vec![inf; nn + 1]; pn + 1];
        dp[0][0] = 0;
        let dist_sq = |a: PointNm, b: PointNm| -> u128 {
            let dx = (i128::from(a.x_nm) - i128::from(b.x_nm)).unsigned_abs();
            let dy = (i128::from(a.y_nm) - i128::from(b.y_nm)).unsigned_abs();
            dx * dx + dy * dy
        };
        for i in 1..=pn {
            for j in 1..=nn {
                let d = isqrt_floor_u128(dist_sq(pos[p_lo + i - 1], neg[n_lo + j - 1]));
                let best_prev = dp[i - 1][j].min(dp[i][j - 1]).min(dp[i - 1][j - 1]);
                dp[i][j] = best_prev.saturating_add(d);
            }
        }
        // Backtrack optimal alignment path
        let mut path = Vec::new();
        let mut i = pn;
        let mut j = nn;
        while i > 0 && j > 0 {
            path.push((p_lo + i - 1, n_lo + j - 1));
            if i == 1 && j == 1 {
                break;
            }
            let c_diag = if i > 1 && j > 1 { dp[i - 1][j - 1] } else { inf };
            let c_up = if i > 1 { dp[i - 1][j] } else { inf };
            let c_left = if j > 1 { dp[i][j - 1] } else { inf };
            if c_diag <= c_up && c_diag <= c_left {
                i -= 1;
                j -= 1;
            } else if c_up <= c_left {
                i -= 1;
            } else {
                j -= 1;
            }
        }
        path.reverse();

        // Pure-integer outlier filter: keep iff dx^2 + dy^2 <= 2 * r^2
        let r_u128 = rule_r as u128;
        let thresh_sq = r_u128.saturating_mul(r_u128).saturating_mul(2);
        path.into_iter()
            .filter(|&(pi, ni)| dist_sq(pos[pi], neg[ni]) <= thresh_sq)
            .collect()
    }

    // Progressive multi-scale matching across ascending DRA spacing thresholds
    let mut spans: Vec<(usize, usize, usize, usize)> = vec![(0, n, 0, m)];
    for &r in &rules {
        let mut next_spans = Vec::new();
        for (p_lo, p_hi, n_lo, n_hi) in spans {
            let local = run_dtw_subrange(pos_pts, neg_pts, p_lo, p_hi, n_lo, n_hi, r);
            if local.is_empty() {
                next_spans.push((p_lo, p_hi, n_lo, n_hi));
                continue;
            }
            let mut prev_p = p_lo;
            let mut prev_n = n_lo;
            for &(pi, ni) in &local {
                if pi > prev_p && ni > prev_n {
                    next_spans.push((prev_p, pi, prev_n, ni));
                }
                matched[pi] = true;
                matched_neg[ni] = true;
                pairs.push((pi, ni));
                prev_p = pi + 1;
                prev_n = ni + 1;
            }
            if prev_p < p_hi && prev_n < n_hi {
                next_spans.push((prev_p, p_hi, prev_n, n_hi));
            }
        }
        spans = next_spans;
        if spans.is_empty() {
            break;
        }
    }

    pairs.sort_unstable();
    pairs.dedup();

    // Eq. (18): merge contiguous same-pos/same-neg connected components into integer midpoints
    let mut centerline = Vec::new();
    let mut idx = 0usize;
    while idx < pairs.len() {
        let mut end = idx + 1;
        while end < pairs.len()
            && (pairs[end].0 == pairs[end - 1].0 || pairs[end].1 == pairs[end - 1].1)
        {
            end += 1;
        }
        let mut sx: i128 = 0;
        let mut sy: i128 = 0;
        let cnt = (end - idx) as i128;
        for &(pi, ni) in &pairs[idx..end] {
            sx += i128::from(pos_pts[pi].x_nm) + i128::from(neg_pts[ni].x_nm);
            sy += i128::from(pos_pts[pi].y_nm) + i128::from(neg_pts[ni].y_nm);
        }
        centerline.push(PointNm {
            x_nm: (sx / (2 * cnt)) as i64,
            y_nm: (sy / (2 * cnt)) as i64,
        });
        idx = end;
    }

    let pos_out = (0..n).filter(|&i| !matched[i]).collect();
    let neg_out = (0..m).filter(|&j| !matched_neg[j]).collect();
    MsdtwCenterlineResult {
        matched_pairs: pairs,
        centerline_pts: dedup_polyline(centerline),
        outlier_indices: (pos_out, neg_out),
    }
}
