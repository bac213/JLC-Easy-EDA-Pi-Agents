"""Stage 3 Reference: Pure Rule-Based Baseline (NO placement coords, NO net-name strings).

Uses ONLY the exact same platform-independent LocalSubgraph inputs that the GNN receives:
- node_feats [N, 32] (category, package L/W, pin count, value log10, net degree, is_power, is_gnd)
- adj [4, N, N] (comp-sig, comp-pwr, comp-gnd, intrinsic IC adjacent-pin coupling)
- pair_indices [M, 3], pair_feats [M, 16]

Provides an honest, strong deterministic baseline for both:
1. 10-class subcircuit role classification
2. (passive, ic, pin) ownership scoring (including shared power rails)
"""

from __future__ import annotations

import math
from typing import Dict, List, Tuple

import numpy as np

from .schema import COMP_CATEGORIES, NUM_ROLES, ROLE_TO_IDX


def _decode_cat(feat: np.ndarray) -> str:
    if feat[9] > 0.5:
        return "NET"
    idx = int(np.argmax(feat[:9]))
    return COMP_CATEGORIES[idx]


def _decode_cap_f(feat: np.ndarray) -> float | None:
    if feat[16] < 0.5:
        return None
    log10_c = feat[17] * 3.0 - 9.0
    return 10.0 ** log10_c


def _decode_res_ohm(feat: np.ndarray) -> float | None:
    if feat[18] < 0.5:
        return None
    log10_r = feat[19] * 2.0 + 2.0
    return 10.0 ** log10_r


def _decode_ind_h(feat: np.ndarray) -> float | None:
    if feat[20] < 0.5:
        return None
    log10_l = feat[21] * 2.0 - 6.0
    return 10.0 ** log10_l


def predict_rules_on_subgraph(
    node_feats: np.ndarray,
    adj: np.ndarray,
    pair_indices: np.ndarray,
    pair_feats: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray]:
    """Return (role_preds [N], ownership_scores [M]) using pure netlist + value rules."""
    n = node_feats.shape[0]
    cats = [_decode_cat(node_feats[i]) for i in range(n)]

    # Reconstruct binary adjacency sets from dense adj[4, N, N]
    sig_adj = (adj[0] > 0.0)
    pwr_adj = (adj[1] > 0.0)
    gnd_adj = (adj[2] > 0.0)
    adj_pin = (adj[3] > 0.0)

    def net_neighbors_of(i: int) -> List[int]:
        return list(np.where(sig_adj[i] | pwr_adj[i] | gnd_adj[i])[0])

    def comp_neighbors_of_net(net_i: int) -> List[int]:
        return [j for j in net_neighbors_of(net_i) if cats[j] != "NET"]

    # Identify switching inductors heuristically (L >= 0.33uH on a low-deg signal net touching an IC)
    dcdc_ics = set()
    dcdc_sw_nets = set()
    dcdc_inductors = set()
    for i in range(n):
        if cats[i] != "L":
            continue
        ind_h = _decode_ind_h(node_feats[i])
        length_mm = math.expm1(float(node_feats[i, 11]))
        is_pwr_l = (ind_h is not None and ind_h >= 3.3e-7) or (ind_h is None and length_mm >= 2.5)
        if not is_pwr_l:
            continue
        sig_nets = list(np.where(sig_adj[i])[0])
        for sn in sig_nets:
            gdeg = math.expm1(float(node_feats[sn, 26]))
            if gdeg > 6.5:
                continue
            ics_on_sn = [c for c in comp_neighbors_of_net(sn) if cats[c] == "IC"]
            if ics_on_sn:
                dcdc_inductors.add(i)
                dcdc_sw_nets.add(sn)
                dcdc_ics.update(ics_on_sn)

    # Identify basic power RC/LC feeds (FB/L/R <= 100R between a power net and a local net with cap+IC)
    rc_feeds = set()
    filtered_nets = set()
    for i in range(n):
        if cats[i] not in ("FB", "L", "R") or i in dcdc_inductors:
            continue
        if node_feats[i, 15] < 0.5:  # not 2-pin
            continue
        p_nets = list(np.where(pwr_adj[i])[0])
        s_nets = list(np.where(sig_adj[i])[0])
        if len(p_nets) == 1 and len(s_nets) == 1:
            if cats[i] == "R":
                r_ohm = _decode_res_ohm(node_feats[i])
                if r_ohm is not None and r_ohm > 100.0:
                    continue
            sn = s_nets[0]
            comps = comp_neighbors_of_net(sn)
            has_ic = any(cats[c] == "IC" for c in comps)
            has_cap_gnd = any(cats[c] == "C" and np.any(gnd_adj[c]) for c in comps)
            if has_ic and has_cap_gnd:
                rc_feeds.add(i)
                filtered_nets.add(sn)

    role_preds = np.full(n, ROLE_TO_IDX["other"], dtype=np.int64)

    for i in range(n):
        cat = cats[i]
        if cat in ("NET", "IC", "CONN", "XTAL", "OTHER"):
            continue
        s_nets = list(np.where(sig_adj[i])[0])
        p_nets = list(np.where(pwr_adj[i])[0])
        g_nets = list(np.where(gnd_adj[i])[0])

        # 1. TVS -> esd_protection
        if cat == "TVS":
            role_preds[i] = ROLE_TO_IDX["esd_protection"]
            continue

        # 2. XTAL load cap
        if cat == "C" and g_nets and s_nets:
            if any(cats[c] == "XTAL" for sn in s_nets for c in comp_neighbors_of_net(sn)):
                role_preds[i] = ROLE_TO_IDX["xtal_load_cap"]
                continue

        # 3. DC-DC inductor or bootstrap cap on SW net
        if i in dcdc_inductors:
            role_preds[i] = ROLE_TO_IDX["dcdc_power_loop"]
            continue
        if cat == "C" and not g_nets and any(sn in dcdc_sw_nets for sn in s_nets):
            role_preds[i] = ROLE_TO_IDX["dcdc_power_loop"]
            continue

        # 4. Diff bridge cap: C spanning two signal nets coupled by adj_pin
        if cat == "C" and len(s_nets) == 2 and not g_nets and not p_nets:
            if adj_pin[s_nets[0], s_nets[1]]:
                role_preds[i] = ROLE_TO_IDX["diff_bridge_cap"]
                continue

        # 5. RC/LC filter feed
        if i in rc_feeds:
            role_preds[i] = ROLE_TO_IDX["rc_lc_filter_feed"]
            continue

        # 6. Diff pair leg (only catches exact adjacent-pin bridge-backed pairs; misses subtle pairs)
        if cat in ("R", "C", "L") and len(s_nets) == 2 and not g_nets and not p_nets:
            # Check if there is a bridge cap across adjacent net
            hit_diff = False
            for sn in s_nets:
                adj_nets = list(np.where(adj_pin[sn])[0])
                for an in adj_nets:
                    for c2 in comp_neighbors_of_net(an):
                        if c2 != i and cats[c2] == "C" and sig_adj[c2, sn]:
                            hit_diff = True
                            break
            if hit_diff:
                role_preds[i] = ROLE_TO_IDX["diff_pair_leg"]
                continue

        # 7. Decoupling caps (power net OR filtered net to GND)
        if cat == "C" and g_nets and (p_nets or any(sn in filtered_nets for sn in s_nets)):
            cap_f = _decode_cap_f(node_feats[i])
            if cap_f is not None:
                role_preds[i] = ROLE_TO_IDX["hf_decoupling"] if cap_f <= 1.0e-6 else ROLE_TO_IDX["bulk_decoupling"]
            else:
                length_mm = math.expm1(float(node_feats[i, 11]))
                role_preds[i] = ROLE_TO_IDX["hf_decoupling"] if length_mm <= 2.4 else ROLE_TO_IDX["bulk_decoupling"]
            continue

        # 8. Resistor touching signal net -> pull_bias_series
        if cat == "R" and s_nets:
            role_preds[i] = ROLE_TO_IDX["pull_bias_series"]
            continue

    # Ownership heuristic baseline (uses ONLY pair_feats, no learned IC/passive embeddings)
    m = pair_feats.shape[0]
    own_scores = np.zeros(m, dtype=np.float32)
    for k in range(m):
        pf = pair_feats[k]
        # Simple handcrafted score: direct hop + low net degree + IC pin share + adj GND + other net match
        score = (
            2.0 * pf[0]                  # is_direct_shared_net
            + 0.5 * (1.0 - pf[0])        # is_two_hop
            + 1.5 * pf[15]               # is_only_ic_on_net
            - 0.35 * pf[4]               # lower shared_net_log_deg preferred
            + 1.0 * pf[13]               # ic_pin_share_of_net
            + 0.4 * pf[9]                # pin_has_adj_gnd
            + 0.3 * pf[7]                # passive_other_net_on_ic
            - 0.1 * pf[8]                # shorter intrinsic pin-to-other-net distance
        )
        own_scores[k] = float(score)

    return role_preds, own_scores
