"""Platform-independent IC-centric dense subgraph builder for GNN training & ONNX inference.

STRICT ZERO-LEAKAGE GUARANTEE:
This module NEVER accesses global placement coordinates (comp.x, comp.y, comp.rot_deg,
pad.abs_x, pad.abs_y) or net name strings beyond the universal (is_power, is_gnd) flags.
Every feature is identically available in JLCPCB/LCEDA (eda-core) and KiCad BEFORE placement.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple

import numpy as np

from .schema import (
    COMP_CAT_TO_IDX,
    NODE_FEAT_DIM,
    NUM_RELATIONS,
    PAIR_FEAT_DIM,
    BoardIR,
    ComponentInfo,
    NetInfo,
    PadInfo,
    norm_log10_cap,
    norm_log10_freq,
    norm_log10_ind,
    norm_log10_res,
)

PASSIVE_CATS = {"R", "C", "L", "FB", "XTAL", "TVS"}


@dataclass
class IntrinsicPinInfo:
    """Intrinsic IC pin properties derived solely from the IC footprint (placement-independent)."""
    ic_ref: str
    pad_num: str
    net_id: int
    local_x: float
    local_y: float
    edge_rel_pos: float       # 0 = center of side, 1 = corner
    has_adj_gnd: bool
    has_adj_pwr: bool
    adj_sig_net_ids: Set[int] = field(default_factory=set)
    # Min intrinsic distance (mm) from this pin to any pin on SAME IC with net_id k
    dist_to_net_mm: Dict[int, float] = field(default_factory=dict)


@dataclass
class CandidatePair:
    passive_ref: str
    passive_node_idx: int
    ic_ref: str
    ic_node_idx: int
    pin_num: str
    shared_net_id: int
    shared_net_node_idx: int
    hop_type: int             # 1 = direct shared net, 2 = 2-hop via 2-pin passive
    features: List[float]     # length PAIR_FEAT_DIM


@dataclass
class LocalSubgraph:
    board_id: str
    anchor_ic_ref: str
    # Node metadata (index 0..N-1)
    node_kinds: List[str]                 # "comp" or "net"
    node_keys: List[str]                  # comp.ref for comp, f"NET:{net_id}" for net
    comp_to_idx: Dict[str, int]
    net_to_idx: Dict[int, int]
    # Dense model tensors (ready for PyTorch / ONNX / tract-onnx)
    node_feats: np.ndarray                # float32 [N, NODE_FEAT_DIM]
    adj: np.ndarray                       # float32 [NUM_RELATIONS, N, N]
    pair_indices: np.ndarray              # int64   [M, 3] -> (passive_idx, ic_idx, net_idx)
    pair_feats: np.ndarray                # float32 [M, PAIR_FEAT_DIM]
    candidates: List[CandidatePair]


def compute_ic_intrinsic_pins(
    ic: ComponentInfo,
    nets: Dict[int, NetInfo],
) -> Dict[str, IntrinsicPinInfo]:
    """Extract purely footprint-intrinsic pin adjacency & power/gnd proximity for an IC."""
    # Collapse multi-pad same pin_num by averaging local_x, local_y
    by_pin: Dict[str, List[PadInfo]] = defaultdict(list)
    for pad in ic.pads:
        key = pad.pad_num if pad.pad_num else f"_{id(pad)}"
        by_pin[key].append(pad)

    pin_coords: Dict[str, Tuple[float, float, int]] = {}
    for pnum, plist in by_pin.items():
        lx = sum(p.local_x for p in plist) / len(plist)
        ly = sum(p.local_y for p in plist) / len(plist)
        # Pick first non-zero net_id
        nid = 0
        for p in plist:
            if p.net_id > 0:
                nid = p.net_id
                break
        pin_coords[pnum] = (lx, ly, nid)

    if not pin_coords:
        return {}

    xs = [v[0] for v in pin_coords.values()]
    ys = [v[1] for v in pin_coords.values()]
    cx = 0.5 * (min(xs) + max(xs))
    cy = 0.5 * (min(ys) + max(ys))
    half_w = max(0.25, 0.5 * (max(xs) - min(xs)))
    half_h = max(0.25, 0.5 * (max(ys) - min(ys)))

    # Exclude large center exposed pad when computing perimeter pitch
    perim_pins: List[Tuple[str, float, float, int]] = []
    for pnum, (lx, ly, nid) in pin_coords.items():
        if len(pin_coords) >= 6 and abs(lx - cx) < 0.28 * half_w and abs(ly - cy) < 0.28 * half_h:
            continue
        perim_pins.append((pnum, lx, ly, nid))
    if len(perim_pins) < 2:
        perim_pins = [(pnum, lx, ly, nid) for pnum, (lx, ly, nid) in pin_coords.items()]

    # Estimate typical pin pitch (median nearest-neighbor distance on perimeter)
    nn_dists = []
    for i, (_, x1, y1, _) in enumerate(perim_pins):
        best = 1e9
        for j, (_, x2, y2, _) in enumerate(perim_pins):
            if i == j:
                continue
            d = math.hypot(x1 - x2, y1 - y2)
            if d > 0.08 and d < best:
                best = d
        if best < 1e8:
            nn_dists.append(best)
    nn_dists.sort()
    pitch = nn_dists[len(nn_dists) // 2] if nn_dists else 1.27
    adj_thresh = max(pitch * 1.48, 0.70)

    # Pre-group all IC pins by net_id for fast dist_to_net_mm
    pins_by_net: Dict[int, List[Tuple[float, float]]] = defaultdict(list)
    for _, (lx, ly, nid) in pin_coords.items():
        if nid > 0:
            pins_by_net[nid].append((lx, ly))

    result: Dict[str, IntrinsicPinInfo] = {}
    perim_set = {p[0] for p in perim_pins}
    for pnum, (lx, ly, nid) in pin_coords.items():
        # Relative position along IC edge: 0 near edge center, 1 near corner
        nx = abs(lx - cx) / half_w
        ny = abs(ly - cy) / half_h
        edge_rel = min(1.0, min(nx, ny))

        has_adj_gnd = False
        has_adj_pwr = False
        adj_sig: Set[int] = set()

        for other_pnum, (ox, oy, onid) in pin_coords.items():
            if other_pnum == pnum or onid <= 0:
                continue
            d = math.hypot(lx - ox, ly - oy)
            if d < 0.08:
                continue
            ni = nets.get(onid)
            if ni is None:
                continue
            # Power/GND proximity check (slightly wider to include nearby EP/corner GND)
            if d <= max(pitch * 2.1, 2.2):
                if ni.is_gnd:
                    has_adj_gnd = True
                elif ni.is_power:
                    has_adj_pwr = True
            # Strict same-side adjacent signal pin coupling for A[3]
            if (
                pnum in perim_set
                and other_pnum in perim_set
                and d <= adj_thresh
                and onid != nid
                and not ni.is_power
                and not ni.is_gnd
            ):
                dx = abs(lx - ox)
                dy = abs(ly - oy)
                # Aligned along same horizontal or vertical pin edge
                if dx <= 0.35 * d or dy <= 0.35 * d:
                    adj_sig.add(onid)

        # Min distance on THIS IC package to each net touching THIS IC
        dist_map: Dict[int, float] = {}
        for target_nid, pts in pins_by_net.items():
            dist_map[target_nid] = min(math.hypot(lx - tx, ly - ty) for tx, ty in pts)

        result[pnum] = IntrinsicPinInfo(
            ic_ref=ic.ref,
            pad_num=pnum,
            net_id=nid,
            local_x=lx,
            local_y=ly,
            edge_rel_pos=edge_rel,
            has_adj_gnd=has_adj_gnd,
            has_adj_pwr=has_adj_pwr,
            adj_sig_net_ids=adj_sig,
            dist_to_net_mm=dist_map,
        )
    return result


def build_board_net_index(board: BoardIR):
    """Pre-index component<->net connectivity for fast subgraph extraction."""
    comp_by_ref: Dict[str, ComponentInfo] = {}
    net_to_comps: Dict[int, List[str]] = defaultdict(list)
    comp_to_nets: Dict[str, Set[int]] = defaultdict(set)
    net_ic_pin_counts: Dict[int, Dict[str, int]] = defaultdict(lambda: defaultdict(int))

    for comp in board.components:
        if comp.dnp:
            continue
        comp_by_ref[comp.ref] = comp
        seen_nets: Set[int] = set()
        seen_pin_net: Set[Tuple[str, int]] = set()
        for pad in comp.pads:
            if pad.net_id <= 0:
                continue
            seen_nets.add(pad.net_id)
            if comp.category == "IC":
                key = (pad.pad_num, pad.net_id)
                if key not in seen_pin_net:
                    seen_pin_net.add(key)
                    net_ic_pin_counts[pad.net_id][comp.ref] += 1
        comp_to_nets[comp.ref] = seen_nets
        for nid in seen_nets:
            net_to_comps[nid].append(comp.ref)

    return comp_by_ref, net_to_comps, comp_to_nets, net_ic_pin_counts


def _encode_comp_node(
    comp: ComponentInfo,
    is_anchor: bool,
    comp_nets: Set[int],
    nets: Dict[int, NetInfo],
) -> np.ndarray:
    """Encode 32-dim universal platform-independent feature vector for a component node."""
    vec = np.zeros(NODE_FEAT_DIM, dtype=np.float32)
    # [0..8]: 9 component categories one-hot
    vec[COMP_CAT_TO_IDX.get(comp.category, 8)] = 1.0
    # [9]: is_net = 0.0
    # [10]: is_large_ic (pin_count >= 16, purely intrinsic & symmetric across competing ICs!)
    vec[10] = 1.0 if (comp.category == "IC" and comp.pin_count >= 16) else 0.0
    # [11..13]: package dimensions (mm)
    length = max(0.1, float(comp.length_mm))
    width = max(0.1, float(comp.width_mm))
    vec[11] = math.log1p(length)
    vec[12] = math.log1p(width)
    vec[13] = min(length, width) / max(length, width, 0.1)
    # [14..15]: pin count
    vec[14] = math.log1p(max(1, comp.pin_count))
    vec[15] = 1.0 if comp.pin_count == 2 else 0.0
    # [16..23]: value magnitudes (C, R, L, Freq)
    vec[16], vec[17] = norm_log10_cap(comp.cap_f)
    vec[18], vec[19] = norm_log10_res(comp.res_ohm)
    vec[20], vec[21] = norm_log10_ind(comp.ind_h)
    vec[22], vec[23] = norm_log10_freq(comp.freq_hz)
    # [24..31]: net degree & power/gnd summary
    degs = []
    touches_pwr = False
    touches_gnd = False
    touches_sig = False
    sig_net_cnt = 0
    for nid in comp_nets:
        ni = nets.get(nid)
        if ni is None:
            continue
        degs.append(ni.global_degree)
        if ni.is_power:
            touches_pwr = True
        elif ni.is_gnd:
            touches_gnd = True
        else:
            touches_sig = True
            sig_net_cnt += 1
    vec[24] = 1.0 if touches_pwr else 0.0
    vec[25] = 1.0 if touches_gnd else 0.0
    vec[26] = math.log1p(max(degs)) if degs else 0.0
    vec[27] = math.log1p(min(degs)) if degs else 0.0
    vec[28] = math.log1p(len(comp_nets))
    vec[29] = 1.0 if (comp_nets and not touches_sig) else 0.0
    vec[30] = 1.0 if touches_sig else 0.0
    vec[31] = 1.0 if (comp.pin_count == 2 and sig_net_cnt >= 2) else 0.0
    return vec


def _encode_net_node(ni: NetInfo, local_deg: int) -> np.ndarray:
    """Encode 32-dim universal platform-independent feature vector for a net node."""
    vec = np.zeros(NODE_FEAT_DIM, dtype=np.float32)
    # [9]: is_net = 1.0
    vec[9] = 1.0
    # [24..31]: net properties (aligned slots with component net features)
    vec[24] = 1.0 if ni.is_power else 0.0
    vec[25] = 1.0 if ni.is_gnd else 0.0
    vec[26] = math.log1p(max(0, ni.global_degree))
    vec[27] = math.log1p(max(0, ni.ic_count))
    vec[28] = math.log1p(max(0, ni.passive_count))
    vec[29] = math.log1p(max(0, ni.conn_count))
    vec[30] = min(1.0, float(local_deg) / max(1.0, float(ni.global_degree)))
    vec[31] = 1.0 if ni.global_degree == 2 else 0.0
    return vec


def _row_normalize(mat: np.ndarray) -> np.ndarray:
    deg = mat.sum(axis=1, keepdims=True)
    return np.divide(mat, np.maximum(deg, 1.0), dtype=np.float32)


def extract_ic_subgraph(
    board: BoardIR,
    anchor_ic_ref: str,
    max_nodes: int = 96,
    max_pwr_passives_per_rail: int = 18,
    max_competing_ics_per_rail: int = 6,
    preindexed: Optional[Tuple] = None,
    ic_pins_cache: Optional[Dict[str, Dict[str, IntrinsicPinInfo]]] = None,
) -> Optional[LocalSubgraph]:
    """Build an IC-centric dense bipartite Component-Net subgraph with ZERO placement leakage."""
    if preindexed is None:
        comp_by_ref, net_to_comps, comp_to_nets, net_ic_pin_counts = build_board_net_index(board)
    else:
        comp_by_ref, net_to_comps, comp_to_nets, net_ic_pin_counts = preindexed

    anchor = comp_by_ref.get(anchor_ic_ref)
    if anchor is None or anchor.category != "IC":
        return None

    nets = board.nets
    anchor_nets = comp_to_nets.get(anchor_ic_ref, set())
    if not anchor_nets:
        return None

    selected_comps: List[str] = [anchor_ic_ref]
    selected_comp_set: Set[str] = {anchor_ic_ref}
    selected_nets: List[int] = []
    selected_net_set: Set[int] = set()

    def add_comp(ref: str) -> bool:
        if ref in selected_comp_set or ref not in comp_by_ref:
            return False
        if len(selected_comps) + len(selected_nets) >= max_nodes:
            return False
        selected_comp_set.add(ref)
        selected_comps.append(ref)
        return True

    def add_net(nid: int) -> bool:
        if nid <= 0 or nid in selected_net_set or nid not in nets:
            return False
        if len(selected_comps) + len(selected_nets) >= max_nodes:
            return False
        selected_net_set.add(nid)
        selected_nets.append(nid)
        return True

    # 1. Add anchor's non-GND nets first (signal nets sorted by low degree, then power nets)
    sig_1hop: List[int] = []
    pwr_1hop: List[int] = []
    gnd_1hop: List[int] = []
    for nid in sorted(anchor_nets, key=lambda n: (nets[n].global_degree if n in nets else 999, n)):
        ni = nets.get(nid)
        if ni is None:
            continue
        if ni.is_gnd:
            gnd_1hop.append(nid)
        elif ni.is_power:
            pwr_1hop.append(nid)
        else:
            sig_1hop.append(nid)

    for nid in sig_1hop:
        add_net(nid)
    for nid in pwr_1hop:
        add_net(nid)
    for nid in gnd_1hop:
        add_net(nid)

    # 2. Add 1-hop passives & neighbors on signal nets (non-power, non-gnd, degree <= 24)
    hop1_passives: List[str] = []
    for nid in sig_1hop:
        ni = nets[nid]
        if ni.global_degree > 24:
            continue
        neighbors = net_to_comps.get(nid, [])
        # Passives first, then CONNs / OTHERs, then up to 2 neighbor ICs
        pass_nb = [r for r in neighbors if r != anchor_ic_ref and comp_by_ref[r].category in PASSIVE_CATS]
        other_nb = [r for r in neighbors if r != anchor_ic_ref and comp_by_ref[r].category in ("CONN", "OTHER")]
        ic_nb = [r for r in neighbors if r != anchor_ic_ref and comp_by_ref[r].category == "IC"]
        for r in pass_nb:
            if add_comp(r):
                hop1_passives.append(r)
        for r in other_nb[:4]:
            add_comp(r)
        for r in ic_nb[:2]:
            add_comp(r)

    # 3. 2-hop expansion through 1-hop 2-pin passives (crucial for RC/LC feeds, XTAL load caps, diff bridge, DC-DC!)
    for pref in hop1_passives:
        pcomp = comp_by_ref[pref]
        if pcomp.pin_count > 4:
            continue
        for far_nid in comp_to_nets.get(pref, set()):
            if far_nid in selected_net_set or far_nid not in nets:
                continue
            far_ni = nets[far_nid]
            add_net(far_nid)
            # Expand 2-hop components only on local non-gnd, non-huge nets
            if not far_ni.is_gnd and not far_ni.is_power and far_ni.global_degree <= 14:
                for r in net_to_comps.get(far_nid, []):
                    if r in selected_comp_set:
                        continue
                    cat = comp_by_ref[r].category
                    if cat in PASSIVE_CATS or cat in ("CONN", "OTHER"):
                        add_comp(r)
                # Add up to 1 IC on the 2-hop net (e.g. far-side driver/receiver)
                for r in net_to_comps.get(far_nid, []):
                    if r not in selected_comp_set and comp_by_ref[r].category == "IC":
                        add_comp(r)
                        break

    # 4. Shared Power Rail neighborhood (competing ICs + power-rail passives, NO placement coords used!)
    for nid in pwr_1hop:
        neighbors = net_to_comps.get(nid, [])
        # Competing ICs on the same power rail (sorted deterministically by pin count desc, then ref)
        competing_ics = [
            r for r in neighbors
            if r != anchor_ic_ref and comp_by_ref[r].category == "IC"
        ]
        competing_ics.sort(key=lambda r: (-comp_by_ref[r].pin_count, r))
        added_ics: List[str] = []
        for r in competing_ics[:max_competing_ics_per_rail]:
            if add_comp(r):
                added_ics.append(r)

        # Also add 1-hop indicator passives (inductor L / FB / XTAL) of competing ICs
        # so the GNN knows whether a competing IC is a DC-DC switcher or MCU!
        for cic in added_ics:
            for cnid in comp_to_nets.get(cic, set()):
                cni = nets.get(cnid)
                if cni is None or cni.is_power or cni.is_gnd or cni.global_degree > 6:
                    continue
                for nb in net_to_comps.get(cnid, []):
                    if nb in selected_comp_set:
                        continue
                    if comp_by_ref[nb].category in ("L", "XTAL", "FB"):
                        if add_net(cnid):
                            add_comp(nb)
                        elif cnid in selected_net_set:
                            add_comp(nb)

        # Passives connected to this power rail (deterministic diverse selection by category & value, NEVER coords!)
        pwr_passives = [
            r for r in neighbors
            if r not in selected_comp_set and comp_by_ref[r].category in PASSIVE_CATS
        ]
        # Prefer decoupling caps (C touching GND) and feed passives (R/FB/L touching a local net)
        def _pwr_passive_key(ref: str) -> Tuple[int, float, str]:
            c = comp_by_ref[ref]
            cnets = comp_to_nets.get(ref, set())
            touches_g = any(nets[n].is_gnd for n in cnets if n in nets)
            # Priority 0: cap to GND; 1: FB/L/R; 2: other
            prio = 0 if (c.category == "C" and touches_g) else (1 if c.category in ("FB", "L", "R") else 2)
            # Spread across values cleanly (no coordinate info!)
            val_key = math.log10(c.cap_f) if (c.cap_f and c.cap_f > 0) else 0.0
            return (prio, -abs(val_key), ref)

        pwr_passives.sort(key=_pwr_passive_key)
        # If more than cap, subsample evenly across sorted list (preserves both HF & Bulk caps!)
        if len(pwr_passives) > max_pwr_passives_per_rail:
            step = len(pwr_passives) / max_pwr_passives_per_rail
            chosen = [pwr_passives[int(i * step)] for i in range(max_pwr_passives_per_rail)]
        else:
            chosen = pwr_passives
        for r in chosen:
            add_comp(r)

    # 5. Ensure every GND net touched by any selected component is present in the subgraph
    for ref in list(selected_comps):
        for nid in comp_to_nets.get(ref, set()):
            ni = nets.get(nid)
            if ni is not None and ni.is_gnd:
                add_net(nid)

    # Build final node list: components first, then nets
    node_kinds: List[str] = ["comp"] * len(selected_comps) + ["net"] * len(selected_nets)
    node_keys: List[str] = list(selected_comps) + [f"NET:{nid}" for nid in selected_nets]
    comp_to_idx: Dict[str, int] = {r: i for i, r in enumerate(selected_comps)}
    net_to_idx: Dict[int, int] = {nid: len(selected_comps) + j for j, nid in enumerate(selected_nets)}
    n_nodes = len(node_kinds)

    if n_nodes < 3:
        return None

    # Build dense adjacency matrices A[4, N, N]
    adj_raw = np.zeros((NUM_RELATIONS, n_nodes, n_nodes), dtype=np.float32)
    net_local_deg: Dict[int, int] = defaultdict(int)

    for ref, cidx in comp_to_idx.items():
        for nid in comp_to_nets.get(ref, set()):
            nidx = net_to_idx.get(nid)
            if nidx is None:
                continue
            ni = nets[nid]
            net_local_deg[nid] += 1
            if ni.is_gnd:
                rel = 2
            elif ni.is_power:
                rel = 1
            else:
                rel = 0
            adj_raw[rel, cidx, nidx] = 1.0
            adj_raw[rel, nidx, cidx] = 1.0

    # Relation 3: Same-side adjacent-pin signal net coupling (purely intrinsic IC footprint geometry!)
    local_ic_pins: Dict[str, Dict[str, IntrinsicPinInfo]] = {}
    for ref in selected_comps:
        comp = comp_by_ref[ref]
        if comp.category != "IC":
            continue
        if ic_pins_cache is not None and ref in ic_pins_cache:
            ipins = ic_pins_cache[ref]
        else:
            ipins = compute_ic_intrinsic_pins(comp, nets)
            if ic_pins_cache is not None:
                ic_pins_cache[ref] = ipins
        local_ic_pins[ref] = ipins

        for pinfo in ipins.values():
            n1 = pinfo.net_id
            idx1 = net_to_idx.get(n1)
            if idx1 is None:
                continue
            for n2 in pinfo.adj_sig_net_ids:
                idx2 = net_to_idx.get(n2)
                if idx2 is not None and idx1 != idx2:
                    adj_raw[3, idx1, idx2] = 1.0
                    adj_raw[3, idx2, idx1] = 1.0

    adj = np.stack([_row_normalize(adj_raw[r]) for r in range(NUM_RELATIONS)], axis=0)

    # Encode node features [N, NODE_FEAT_DIM]
    node_feats = np.zeros((n_nodes, NODE_FEAT_DIM), dtype=np.float32)
    for ref, cidx in comp_to_idx.items():
        node_feats[cidx] = _encode_comp_node(
            comp_by_ref[ref],
            is_anchor=(ref == anchor_ic_ref),
            comp_nets=comp_to_nets.get(ref, set()),
            nets=nets,
        )
    for nid, nidx in net_to_idx.items():
        node_feats[nidx] = _encode_net_node(nets[nid], net_local_deg.get(nid, 0))

    # Build candidate (passive, ic, pin) pairs for Ownership Head
    candidates: List[CandidatePair] = []
    # Precompute total IC pins per net globally
    total_ic_pins_on_net: Dict[int, int] = {
        nid: sum(cmap.values()) for nid, cmap in net_ic_pin_counts.items()
    }
    # Precompute power pin count and signal-net count per local IC
    ic_pwr_pin_count: Dict[str, int] = {}
    ic_sig_net_count: Dict[str, int] = {}
    for ic_ref, ipins in local_ic_pins.items():
        ic_pwr_pin_count[ic_ref] = sum(
            1 for p in ipins.values() if p.net_id in nets and nets[p.net_id].is_power
        )
        ic_sig_net_count[ic_ref] = len(
            {p.net_id for p in ipins.values() if p.net_id in nets and not nets[p.net_id].is_power and not nets[p.net_id].is_gnd}
        )

    seen_cand: Set[Tuple[str, str, str]] = set()

    def _add_candidate(
        pref: str,
        ic_ref: str,
        pinfo: IntrinsicPinInfo,
        shared_nid: int,
        hop_type: int,
    ) -> None:
        key = (pref, ic_ref, pinfo.pad_num)
        if key in seen_cand:
            return
        nidx = net_to_idx.get(shared_nid)
        if nidx is None:
            return
        seen_cand.add(key)

        pcomp = comp_by_ref[pref]
        iccomp = comp_by_ref[ic_ref]
        ni = nets[shared_nid]

        # Passive's other nets (besides shared_nid)
        pnets = comp_to_nets.get(pref, set())
        other_nets = [n for n in pnets if n != shared_nid and n in nets]

        # Does THIS IC also touch passive's other net (e.g., matching AGND/DGND or diff bridge)?
        other_on_ic = False
        min_other_dist = 50.0
        for onid in other_nets:
            if onid in pinfo.dist_to_net_mm:
                other_on_ic = True
                d = pinfo.dist_to_net_mm[onid]
                if d < min_other_dist:
                    min_other_dist = d

        ic_pins_this_net = net_ic_pin_counts.get(shared_nid, {}).get(ic_ref, 1)
        tot_ic_pins = max(1, total_ic_pins_on_net.get(shared_nid, ic_pins_this_net))

        feats = [
            1.0 if hop_type == 1 else 0.0,                           # 0: is_direct_shared_net (0 = 2-hop)
            math.log1p(max(1, iccomp.pin_count)),                    # 1: ic_pin_count_log
            1.0 if ni.is_power else 0.0,                             # 2: shared_net_is_power
            math.log1p(ic_sig_net_count.get(ic_ref, 0)),             # 3: ic_sig_net_count_log
            math.log1p(max(0, ni.global_degree)),                    # 4: shared_net_log_deg
            math.log1p(max(0, ni.ic_count)),                         # 5: shared_net_ic_count_log
            math.log1p(max(1, ic_pins_this_net)),                    # 6: ic_pins_on_shared_net_log
            1.0 if other_on_ic else 0.0,                             # 7: passive_other_net_on_ic
            math.log1p(min_other_dist),                              # 8: pin_to_other_net_pin_mm (intrinsic!)
            1.0 if pinfo.has_adj_gnd else 0.0,                       # 9: pin_has_adj_gnd
            1.0 if pinfo.has_adj_pwr else 0.0,                       # 10: pin_has_adj_pwr
            float(pinfo.edge_rel_pos),                               # 11: pin_edge_rel_pos
            math.log((max(0.1, pcomp.length_mm) + 0.1) / (max(0.1, iccomp.length_mm) + 0.1)),  # 12: size_ratio_log
            float(ic_pins_this_net) / float(tot_ic_pins),            # 13: ic_pin_share_of_net
            math.log1p(ic_pwr_pin_count.get(ic_ref, 0)),             # 14: ic_power_pin_count_log
            1.0 if ni.ic_count == 1 else 0.0,                        # 15: is_only_ic_on_net
        ]
        candidates.append(
            CandidatePair(
                passive_ref=pref,
                passive_node_idx=comp_to_idx[pref],
                ic_ref=ic_ref,
                ic_node_idx=comp_to_idx[ic_ref],
                pin_num=pinfo.pad_num,
                shared_net_id=shared_nid,
                shared_net_node_idx=nidx,
                hop_type=hop_type,
                features=feats,
            )
        )

    # Index local IC pins by net_id
    net_to_local_ic_pins: Dict[int, List[Tuple[str, IntrinsicPinInfo]]] = defaultdict(list)
    for ic_ref, ipins in local_ic_pins.items():
        for pinfo in ipins.values():
            if pinfo.net_id > 0:
                net_to_local_ic_pins[pinfo.net_id].append((ic_ref, pinfo))

    for pref in selected_comps:
        pcomp = comp_by_ref[pref]
        if pcomp.category not in PASSIVE_CATS:
            continue
        pnets = comp_to_nets.get(pref, set())

        # 1-hop candidates on non-GND nets
        direct_ic_found = False
        for nid in pnets:
            ni = nets.get(nid)
            if ni is None or ni.is_gnd or nid not in net_to_idx:
                continue
            pin_matches = net_to_local_ic_pins.get(nid, [])
            # Cap extremely redundant power pins on a single mega-IC to <= 10 representative pins per IC
            per_ic_cnt: Dict[str, int] = defaultdict(int)
            # Deterministic ordering preferring pins adjacent to GND for power nets
            pin_matches_sorted = sorted(
                pin_matches,
                key=lambda x: (x[0] != anchor_ic_ref, not x[1].has_adj_gnd, x[0], x[1].pad_num),
            )
            for ic_ref, pinfo in pin_matches_sorted:
                if per_ic_cnt[ic_ref] >= 16:
                    continue
                per_ic_cnt[ic_ref] += 1
                _add_candidate(pref, ic_ref, pinfo, nid, hop_type=1)
                direct_ic_found = True

        # 2-hop candidates (through a 2-pin passive on a low-deg signal net, e.g. xtal_load_cap / diff_bridge_cap)
        for nid in pnets:
            ni = nets.get(nid)
            if ni is None or ni.is_gnd or ni.is_power or ni.global_degree > 8:
                continue
            for mid_ref in net_to_comps.get(nid, []):
                if mid_ref == pref or mid_ref not in comp_to_idx:
                    continue
                mid_comp = comp_by_ref[mid_ref]
                if mid_comp.category not in PASSIVE_CATS or mid_comp.pin_count > 4:
                    continue
                for far_nid in comp_to_nets.get(mid_ref, set()):
                    if far_nid == nid or far_nid not in net_to_idx:
                        continue
                    far_ni = nets.get(far_nid)
                    if far_ni is None or far_ni.is_gnd or far_ni.is_power or far_ni.global_degree > 8:
                        continue
                    for ic_ref, pinfo in net_to_local_ic_pins.get(far_nid, []):
                        _add_candidate(pref, ic_ref, pinfo, far_nid, hop_type=2)

    if candidates:
        pair_indices = np.array(
            [[c.passive_node_idx, c.ic_node_idx, c.shared_net_node_idx] for c in candidates],
            dtype=np.int64,
        )
        pair_feats = np.array([c.features for c in candidates], dtype=np.float32)
    else:
        pair_indices = np.zeros((0, 3), dtype=np.int64)
        pair_feats = np.zeros((0, PAIR_FEAT_DIM), dtype=np.float32)

    return LocalSubgraph(
        board_id=board.board_id,
        anchor_ic_ref=anchor_ic_ref,
        node_kinds=node_kinds,
        node_keys=node_keys,
        comp_to_idx=comp_to_idx,
        net_to_idx=net_to_idx,
        node_feats=node_feats,
        adj=adj,
        pair_indices=pair_indices,
        pair_feats=pair_feats,
        candidates=candidates,
    )
