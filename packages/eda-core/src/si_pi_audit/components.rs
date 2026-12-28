use std::collections::{BTreeMap, BTreeSet};

use crate::PointNm;

use super::geometry::{dist_mm, AuditFinding, AuditPhase, Verdict};

// ============================================================================
// R5: Bipartite Demand-Slot Missing-Component & Parallel Pull-Up Audit
// ============================================================================

#[derive(Debug, Clone)]
pub struct DemandSlot {
    pub slot_id: String,
    pub rail_net: String,
    pub return_net: String,
    pub anchor_pt: PointNm,
    pub min_value: f64,
    pub max_value: f64,
    pub max_distance_mm: f64,
}

#[derive(Debug, Clone)]
pub struct InstalledPassive {
    pub ref_des: String,
    pub net_a: String,
    pub net_b: String,
    pub center: PointNm,
    /// Parsed value in Farads (caps) or Ohms (resistors); `None` means unparsed/missing datasheet value.
    pub value: Option<f64>,
    pub dnp: bool,
    /// Maximum number of slots this single component is allowed to satisfy (default 1 = no double-counting!).
    pub share_capacity: usize,
}

#[derive(Debug, Clone)]
pub struct MissingCompAuditResult {
    pub finding: AuditFinding,
    pub matched_slots: BTreeMap<String, String>,
    pub unsatisfied_slots: Vec<String>,
}

/// R5 auditor: exact bipartite maximum matching between per-pin demand slots and installed passives.
/// Prevents one distant capacitor from falsely covering multiple IC power pins.
pub fn audit_missing_components(
    rule_id: &str,
    slots: &[DemandSlot],
    installed: &[InstalledPassive],
) -> MissingCompAuditResult {
    if slots.is_empty() {
        return MissingCompAuditResult {
            finding: AuditFinding {
                rule_id: rule_id.into(),
                phase: AuditPhase::Placement,
                status: Verdict::Na,
                observed_lo: Some(0.0),
                observed_hi: Some(0.0),
                limit: Some(0.0),
                unit: "slots".into(),
                entity_ids: vec![],
                witness: "no component demand slots declared".into(),
                missing: vec![],
            },
            matched_slots: BTreeMap::new(),
            unsatisfied_slots: vec![],
        };
    }

    // Reject duplicate slot_ids upfront so 1 matched cap can never mask an unmatched duplicate slot!
    let mut seen_slot_ids: BTreeSet<&str> = BTreeSet::new();
    for slot in slots {
        if !seen_slot_ids.insert(slot.slot_id.as_str()) {
            return MissingCompAuditResult {
                finding: AuditFinding {
                    rule_id: rule_id.into(),
                    phase: AuditPhase::Placement,
                    status: Verdict::Fail,
                    observed_lo: Some(0.0),
                    observed_hi: Some(0.0),
                    limit: Some(slots.len() as f64),
                    unit: "slots".into(),
                    entity_ids: vec![slot.slot_id.clone()],
                    witness: format!("duplicate demand slot_id '{}' rejected", slot.slot_id),
                    missing: vec![],
                },
                matched_slots: BTreeMap::new(),
                unsatisfied_slots: slots.iter().map(|s| s.slot_id.clone()).collect(),
            };
        }
    }

    // Expand installed components by exact share_capacity (share_capacity == 0 contributes 0 capacity!)
    let mut rhs_owner: Vec<usize> = Vec::new();
    let mut missing_val_refs: BTreeSet<String> = BTreeSet::new();
    for (ci, comp) in installed.iter().enumerate() {
        if comp.dnp || comp.share_capacity == 0 {
            continue;
        }
        for _ in 0..comp.share_capacity {
            rhs_owner.push(ci);
        }
    }

    // Build TWO adjacency graphs:
    // 1) `adj_known`: strictly verified values in [min_value, max_value]
    // 2) `adj_optimistic`: `adj_known` PLUS unparsed-value (`None`) components matching net & distance
    // Dual Kuhn matching makes Pass / Fail / Unknown 100% invariant to matching order!
    let mut adj_known: Vec<Vec<usize>> = vec![vec![]; slots.len()];
    let mut adj_optimistic: Vec<Vec<usize>> = vec![vec![]; slots.len()];

    for (si, slot) in slots.iter().enumerate() {
        for (ri, &ci) in rhs_owner.iter().enumerate() {
            let comp = &installed[ci];
            let nets_match = (comp.net_a.eq_ignore_ascii_case(&slot.rail_net)
                && comp.net_b.eq_ignore_ascii_case(&slot.return_net))
                || (comp.net_b.eq_ignore_ascii_case(&slot.rail_net)
                    && comp.net_a.eq_ignore_ascii_case(&slot.return_net));
            if !nets_match {
                continue;
            }
            if dist_mm(slot.anchor_pt, comp.center) > slot.max_distance_mm + 1e-6 {
                continue;
            }
            match comp.value {
                Some(v) if v >= slot.min_value && v <= slot.max_value => {
                    adj_known[si].push(ri);
                    adj_optimistic[si].push(ri);
                }
                None => {
                    adj_optimistic[si].push(ri);
                    missing_val_refs.insert(comp.ref_des.clone());
                }
                _ => {}
            }
        }
    }

    // Deterministic Kuhn's augmenting-path bipartite maximum matching
    fn run_kuhn(n_left: usize, n_right: usize, adj: &[Vec<usize>]) -> Vec<Option<usize>> {
        let mut match_r: Vec<Option<usize>> = vec![None; n_right];
        fn dfs(u: usize, adj: &[Vec<usize>], vis: &mut [bool], match_r: &mut [Option<usize>]) -> bool {
            for &v in &adj[u] {
                if vis[v] {
                    continue;
                }
                vis[v] = true;
                if match_r[v].is_none() || dfs(match_r[v].unwrap(), adj, vis, match_r) {
                    match_r[v] = Some(u);
                    return true;
                }
            }
            false
        }
        for si in 0..n_left {
            let mut vis = vec![false; n_right];
            dfs(si, adj, &mut vis, &mut match_r);
        }
        match_r
    }

    let match_known = run_kuhn(slots.len(), rhs_owner.len(), &adj_known);
    let match_opt = run_kuhn(slots.len(), rhs_owner.len(), &adj_optimistic);

    let mut matched_by_idx: Vec<Option<String>> = vec![None; slots.len()];
    let mut matched_slots = BTreeMap::new();
    for (ri, opt_si) in match_known.iter().enumerate() {
        if let Some(si) = opt_si {
            let r = installed[rhs_owner[ri]].ref_des.clone();
            matched_by_idx[*si] = Some(r.clone());
            matched_slots.insert(slots[*si].slot_id.clone(), r);
        }
    }
    let known_count = matched_by_idx.iter().filter(|m| m.is_some()).count();
    let optimistic_count = match_opt.iter().filter(|m| m.is_some()).count();

    let mut unsatisfied_slots = Vec::new();
    for (si, slot) in slots.iter().enumerate() {
        if matched_by_idx[si].is_none() {
            unsatisfied_slots.push(slot.slot_id.clone());
        }
    }

    let status = if known_count == slots.len() {
        Verdict::Pass
    } else if optimistic_count < slots.len() {
        Verdict::Fail
    } else {
        Verdict::Unknown
    };

    let matched_count = known_count as f64;
    let total_count = slots.len() as f64;

    MissingCompAuditResult {
        finding: AuditFinding {
            rule_id: rule_id.into(),
            phase: AuditPhase::Placement,
            status,
            observed_lo: Some(matched_count),
            observed_hi: Some(matched_count),
            limit: Some(total_count),
            unit: "slots".into(),
            entity_ids: if unsatisfied_slots.is_empty() {
                slots.iter().map(|s| s.slot_id.clone()).collect()
            } else {
                unsatisfied_slots.clone()
            },
            witness: format!(
                "matched {}/{} demand slots; unsatisfied={:?}",
                matched_slots.len(),
                slots.len(),
                unsatisfied_slots
            ),
            missing: missing_val_refs.into_iter().collect(),
        },
        matched_slots,
        unsatisfied_slots,
    }
}

/// Compute exact parallel equivalent resistance `R_eq = 1 / sum(1 / R_i)` in Ohms.
/// Returns `None` if empty or any resistance is non-positive / non-finite.
pub fn parallel_resistance_ohm(resistors_ohm: &[f64]) -> Option<f64> {
    if resistors_ohm.is_empty() {
        return None;
    }
    let mut inv_sum = 0.0f64;
    for &r in resistors_ohm {
        if !r.is_finite() || r <= 0.0 {
            return None;
        }
        inv_sum += 1.0 / r;
    }
    if inv_sum <= 0.0 || !inv_sum.is_finite() {
        None
    } else {
        Some(1.0 / inv_sum)
    }
}
