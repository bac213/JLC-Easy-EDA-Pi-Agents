use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BusReject {
    EmptyBus,
    DuplicateLaneId(String),
    InvalidPermutation(String),
    InsufficientLayers,
}

#[derive(Debug, Clone)]
pub struct BusLane {
    pub id: String,
    pub net: String,
    /// Ordered 0..K emission rank at source escape cut.
    pub start_rank: usize,
    /// Ordered 0..K arrival rank at destination escape cut.
    pub end_rank: usize,
    pub start_layer: i32,
    pub end_layer: i32,
    pub is_diff_pair: bool,
    /// True if P sits clockwise/left of N along the forward bus axis at source escape.
    pub start_polarity_cw: bool,
    /// True if P sits clockwise/left of N along the forward bus axis at destination escape.
    pub end_polarity_cw: bool,
}

/// Ordered crossing pair `(lane_a_rank, lane_b_rank)` with `lane_a_rank < lane_b_rank`
/// whose destination ranks invert (`end_a > end_b`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct InversionPair {
    pub i: usize,
    pub j: usize,
}

/// Strict crossing-order precedence `earlier` must occur before `later` along the bus trunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CrossingPrecedence {
    pub earlier: InversionPair,
    pub later: InversionPair,
}

/// Disjunctive 3-line crossing constraint for a full-inversion triple `i < j < m`
/// (`pi[i] > pi[j] > pi[m]`): the outer crossing `middle = (i, m)` MUST occur strictly
/// between `outer_a = (i, j)` and `outer_b = (j, m)` (either `outer_a < middle < outer_b`
/// or `outer_b < middle < outer_a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MiddleCrossingDisjunction {
    pub middle: InversionPair,
    pub outer_a: InversionPair,
    pub outer_b: InversionPair,
}

#[derive(Debug, Clone)]
pub struct BusCrossingDiagnosis {
    pub lane_count: usize,
    /// Destination permutation `pi[start_rank] = end_rank`.
    pub permutation: Vec<usize>,
    /// All inversion pairs `i < j` with `pi[i] > pi[j]`.
    pub inversions: Vec<InversionPair>,
    /// Length of the Longest Increasing Subsequence of `pi`.
    pub lis_length: usize,
    /// True iff all lanes start and end on the exact same copper layer.
    pub all_same_side: bool,
    /// Exact Lemma 1 lower bound `2 * (K - LIS(pi))` on 2-layer same-side via count (None if mixed layers).
    pub two_layer_same_side_via_lower_bound: Option<usize>,
    /// Mandatory partial-order constraints between shared-lane crossings (2610.35601v1 §3).
    pub mandatory_precedences: Vec<CrossingPrecedence>,
    /// Disjunctive betweenness constraints for full-inversion triples (`i < j < m` all inverted).
    pub disjunctive_triples: Vec<MiddleCrossingDisjunction>,
    /// Number of inversions involving each lane (`lane_id -> conflict_count`).
    pub conflict_degree_by_lane: BTreeMap<String, usize>,
    /// Differential lanes whose chirality flips (`start_polarity_cw != end_polarity_cw`) and
    /// therefore require an explicit staggered dual-via polarity swap (never net swapping!).
    pub polarity_swap_required: Vec<String>,
    /// Lanes that belong to a maximum planar (non-crossing) LIS subset and can remain on the primary layer.
    pub planar_backbone_lanes: Vec<String>,
}

/// Compute exact Longest Increasing Subsequence indices of `perm` deterministically (`O(K log K)`).
fn lis_indices(perm: &[usize]) -> Vec<usize> {
    let n = perm.len();
    if n == 0 {
        return vec![];
    }
    let mut tails_val: Vec<usize> = Vec::new();
    let mut tails_idx: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; n];

    for (i, &v) in perm.iter().enumerate() {
        let pos = tails_val.partition_point(|&x| x < v);
        if pos > 0 {
            prev[i] = Some(tails_idx[pos - 1]);
        }
        if pos == tails_val.len() {
            tails_val.push(v);
            tails_idx.push(i);
        } else {
            tails_val[pos] = v;
            tails_idx[pos] = i;
        }
    }

    let mut out = Vec::with_capacity(tails_idx.len());
    let mut cur = tails_idx.last().copied();
    while let Some(idx) = cur {
        out.push(idx);
        cur = prev[idx];
    }
    out.reverse();
    out
}

/// Diagnose a fixed-escape BGA-to-BGA bus window in `O(K^2)` / `O(K^3)` (small local bus `K <= 128`).
pub fn diagnose_bus_window(
    lanes: &[BusLane],
    available_layers: &[i32],
) -> Result<BusCrossingDiagnosis, BusReject> {
    if lanes.is_empty() {
        return Err(BusReject::EmptyBus);
    }
    if available_layers.is_empty() {
        return Err(BusReject::InsufficientLayers);
    }
    let k = lanes.len();
    let mut seen_ids = BTreeSet::new();
    let mut seen_start = vec![false; k];
    let mut seen_end = vec![false; k];
    let mut by_start: Vec<Option<&BusLane>> = vec![None; k];

    for lane in lanes {
        if !seen_ids.insert(lane.id.as_str()) {
            return Err(BusReject::DuplicateLaneId(lane.id.clone()));
        }
        if lane.start_rank >= k || lane.end_rank >= k {
            return Err(BusReject::InvalidPermutation(format!(
                "lane {} rank out of 0..{} bounds",
                lane.id, k
            )));
        }
        if seen_start[lane.start_rank] || seen_end[lane.end_rank] {
            return Err(BusReject::InvalidPermutation(format!(
                "duplicate start/end rank on lane {}",
                lane.id
            )));
        }
        seen_start[lane.start_rank] = true;
        seen_end[lane.end_rank] = true;
        by_start[lane.start_rank] = Some(lane);
    }

    let ordered: Vec<&BusLane> = by_start.into_iter().map(|o| o.unwrap()).collect();
    let permutation: Vec<usize> = ordered.iter().map(|l| l.end_rank).collect();

    let mut inversions = Vec::new();
    let mut inv_set = BTreeSet::new();
    let mut conflict_degree_by_lane: BTreeMap<String, usize> =
        ordered.iter().map(|l| (l.id.clone(), 0usize)).collect();

    for i in 0..k {
        for j in (i + 1)..k {
            if permutation[i] > permutation[j] {
                let p = InversionPair { i, j };
                inversions.push(p);
                inv_set.insert(p);
                *conflict_degree_by_lane.get_mut(&ordered[i].id).unwrap() += 1;
                *conflict_degree_by_lane.get_mut(&ordered[j].id).unwrap() += 1;
            }
        }
    }

    // Extract mandatory 3-line crossing-order precedences (2610.35601v1 §3):
    // For i < j < m:
    // - If ONLY (i,j) and (i,m) invert (and (j,m) does NOT) -> t_{i,j} < t_{i,m}
    // - If ONLY (i,m) and (j,m) invert (and (i,j) does NOT) -> t_{j,m} < t_{i,m}
    let mut prec_set = BTreeSet::new();
    let mut disj_set = BTreeSet::new();
    for i in 0..k {
        for j in (i + 1)..k {
            for m in (j + 1)..k {
                let ij = inv_set.contains(&InversionPair { i, j });
                let im = inv_set.contains(&InversionPair { i, j: m });
                let jm = inv_set.contains(&InversionPair { i: j, j: m });
                if ij && im && !jm {
                    prec_set.insert(CrossingPrecedence {
                        earlier: InversionPair { i, j },
                        later: InversionPair { i, j: m },
                    });
                } else if !ij && im && jm {
                    prec_set.insert(CrossingPrecedence {
                        earlier: InversionPair { i: j, j: m },
                        later: InversionPair { i, j: m },
                    });
                } else if ij && im && jm {
                    disj_set.insert(MiddleCrossingDisjunction {
                        middle: InversionPair { i, j: m },
                        outer_a: InversionPair { i, j },
                        outer_b: InversionPair { i: j, j: m },
                    });
                }
            }
        }
    }
    let mandatory_precedences: Vec<CrossingPrecedence> = prec_set.into_iter().collect();
    let disjunctive_triples: Vec<MiddleCrossingDisjunction> = disj_set.into_iter().collect();

    let lis_idx = lis_indices(&permutation);
    let lis_length = lis_idx.len();
    let planar_backbone_lanes: Vec<String> = lis_idx.iter().map(|&idx| ordered[idx].id.clone()).collect();

    let first_layer = ordered[0].start_layer;
    let all_same_side = ordered
        .iter()
        .all(|l| l.start_layer == first_layer && l.end_layer == first_layer);
    let two_layer_same_side_via_lower_bound = if all_same_side && available_layers.len() >= 2 {
        Some(2 * (k - lis_length))
    } else if all_same_side && inversions.is_empty() {
        Some(0)
    } else {
        None
    };

    let polarity_swap_required: Vec<String> = ordered
        .iter()
        .filter(|l| l.is_diff_pair && l.start_polarity_cw != l.end_polarity_cw)
        .map(|l| l.id.clone())
        .collect();

    Ok(BusCrossingDiagnosis {
        lane_count: k,
        permutation,
        inversions,
        lis_length,
        all_same_side,
        two_layer_same_side_via_lower_bound,
        mandatory_precedences,
        disjunctive_triples,
        conflict_degree_by_lane,
        polarity_swap_required,
        planar_backbone_lanes,
    })
}
