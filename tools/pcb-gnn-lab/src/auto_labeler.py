"""Stage 2: Geometry + Topology auto-weak-labeling & physical placement ground-truth extractor.

Extracts human engineers' true placement semantics from routed .kicad_pcb boards:
- True passive-to-(IC, pin) ownership from real pad-to-pad copper/placement distances
- Physical metrics: pin distance (mm), RC/LC series order, differential pair symmetry, relative orientation
- High-precision 10-class subcircuit role labels with human-auditable rationale strings
"""

from __future__ import annotations

import math
import re
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple

from .graph_features import PASSIVE_CATS, build_board_net_index, compute_ic_intrinsic_pins
from .schema import BoardIR, ComponentInfo, NetInfo, PadInfo, ROLE_TO_IDX

# Net name patterns used ONLY for ground-truth weak-labeling supervision (NEVER fed to GNN!)
_DIFF_PAIR_SUFFIX_RE = re.compile(
    r"^(.+?)(?:(_?[pn])|([+-])|(_?pos|_?neg)|(_?dp|_?dm)|(_?p\d+|_?n\d+)|(_?h|_?l))$",
    re.IGNORECASE,
)
_DCDC_IC_RE = re.compile(
    r"(tps5|tps6|tps4|mp15|mp23|mp24|mp14|mp87|lm25|lm26|lmr1|lmr3|xl40|xl60|sy80|sy81|sy82|sy83|"
    r"mt3608|sx1308|rt80|rt82|lt34|lt35|lt86|ltc3|aoz1|aoz2|ap62|ap63|ap64|mcp16|max17|isl8|"
    r"ncp3|bq24|bq25|eta3|eta1|ry8|tmi3|me31|sc8|ip23|ip53|sw35|pam23|tlv62|buck|boost|dcdc|stepdown|stepup)",
    re.IGNORECASE,
)
_SW_NET_RE = re.compile(r"(^|[/_.\-])(sw\d*|lx\d*|ph\d*|switch|ind|bst|boot)($|[/_.\-])", re.IGNORECASE)
_FB_NET_RE = re.compile(r"(^|[/_.\-])(fb\d*|vsense|vfb|comp|isense|ss|rt|softstart)($|[/_.\-])", re.IGNORECASE)
_CAP_ISLAND_NET_RE = re.compile(
    r"(^|[/_.\-])(vcap\d*|vcom|vref\d*|vreg\d*|byp|bypass|ldo|capp|capn|avdd|dvdd|vdda|vdd_core|vddcore|vcore|vint|afilter|ref)($|[/_.\-])",
    re.IGNORECASE,
)
_XTAL_NET_RE = re.compile(
    r"(^|[/_.\-])(xtal|osc|xi|xo|xin|xout|osc_in|osc_out|oscin|oscout|hse|lse|x1|x2|clkin)($|[/_.\-])",
    re.IGNORECASE,
)


@dataclass
class PhysicalGT:
    """Human engineer's real physical placement truth for a passive component."""
    comp_ref: str
    role: str
    role_idx: int
    confidence: float                     # 0..1 labeling confidence
    reason: str                           # human-readable audit rationale
    owner_ic_ref: Optional[str] = None
    owner_pin_num: Optional[str] = None
    owner_net_id: int = 0
    owner_hop: int = 0                    # 1 = direct net, 2 = 2-hop via passive
    pin_dist_mm: float = 999.0            # true pad-to-pad distance (mm)
    same_layer: bool = True
    is_shared_power_rail: bool = False    # True when owner_net is a power rail shared by >=2 ICs or >=2 IC pins
    rel_orientation: str = "unknown"      # radial_inward / radial_outward / tangential / unknown
    rel_angle_deg: float = 0.0            # angle of passive axis vs vector from IC edge
    series_order_rank: int = -1           # 0=closest to IC, 1=next, ... within same RC/LC net
    pair_partner_ref: Optional[str] = None
    pair_symmetric: bool = False


def _pad_distance(p1: PadInfo, p2: PadInfo) -> float:
    return math.hypot(p1.abs_x - p2.abs_x, p1.abs_y - p2.abs_y)


def _min_comp_pad_dist(c1: ComponentInfo, c2: ComponentInfo) -> float:
    best = 999.0
    for a in c1.pads:
        for b in c2.pads:
            d = _pad_distance(a, b)
            if d < best:
                best = d
    return best


def _min_dist_to_net_pad(comp: ComponentInfo, ic: ComponentInfo, net_id: int) -> Tuple[float, Optional[str], Optional[PadInfo], Optional[PadInfo]]:
    """Minimum physical pad-to-pad distance between `comp` and `ic` on `net_id`."""
    c_pads = [p for p in comp.pads if p.net_id == net_id]
    ic_pads = [p for p in ic.pads if p.net_id == net_id]
    if not c_pads or not ic_pads:
        return 999.0, None, None, None
    best = 999.0
    best_pnum = None
    best_cp = None
    best_ip = None
    for cp in c_pads:
        for ip in ic_pads:
            d = _pad_distance(cp, ip)
            if d < best:
                best = d
                best_pnum = ip.pad_num
                best_cp = cp
                best_ip = ip
    return best, best_pnum, best_cp, best_ip


def _are_diff_net_names(name_a: str, name_b: str) -> bool:
    """Check if two net names form a standard differential pair (+ / -, _P / _N, DP / DM, H / L)."""
    if not name_a or not name_b or name_a == name_b:
        return False
    a = name_a.rsplit("/", 1)[-1].strip()
    b = name_b.rsplit("/", 1)[-1].strip()
    if a.startswith("Net-(") or b.startswith("Net-(") or a.startswith("$") or b.startswith("$"):
        return False
    pairs = [
        ("+", "-"), ("_p", "_n"), ("_pos", "_neg"), ("dp", "dm"),
        ("p", "n"), ("_h", "_l"), ("h", "l"), ("_a", "_b"),
    ]
    al, bl = a.lower(), b.lower()
    for s1, s2 in pairs:
        if al.endswith(s1) and bl.endswith(s2):
            base_a = al[:-len(s1)]
            base_b = bl[:-len(s2)]
            if base_a and base_a == base_b:
                # Guard against 1-char false positives like 'p'/'n' on short names
                if len(s1) == 1 and s1 in ("p", "n", "h", "l") and len(base_a) < 2:
                    continue
                return True
        if al.endswith(s2) and bl.endswith(s1):
            base_a = al[:-len(s2)]
            base_b = bl[:-len(s1)]
            if base_a and base_a == base_b:
                if len(s1) == 1 and s1 in ("p", "n", "h", "l") and len(base_a) < 2:
                    continue
                return True
    return False


def _compute_relative_orientation(
    passive: ComponentInfo,
    ic: ComponentInfo,
    ic_pad: Optional[PadInfo],
    passive_target_pad: Optional[PadInfo],
) -> Tuple[str, float]:
    """Compute passive physical orientation relative to the owner IC edge/pin."""
    if len(passive.pads) < 2 or ic_pad is None:
        return "unknown", 0.0
    # Vector along 2-pin passive from target pad to far pad
    if passive_target_pad is not None:
        other_pads = [p for p in passive.pads if p.pad_num != passive_target_pad.pad_num]
        if not other_pads:
            return "unknown", 0.0
        far = other_pads[0]
        vx = far.abs_x - passive_target_pad.abs_x
        vy = far.abs_y - passive_target_pad.abs_y
    else:
        vx = passive.pads[1].abs_x - passive.pads[0].abs_x
        vy = passive.pads[1].abs_y - passive.pads[0].abs_y

    v_norm = math.hypot(vx, vy)
    if v_norm < 1e-3:
        return "unknown", 0.0

    # Outward vector from IC center through owner IC pin
    ox = ic_pad.abs_x - ic.x
    oy = ic_pad.abs_y - ic.y
    o_norm = math.hypot(ox, oy)
    if o_norm < 1e-3:
        ox = passive.x - ic.x
        oy = passive.y - ic.y
        o_norm = math.hypot(ox, oy)
    if o_norm < 1e-3:
        return "unknown", 0.0

    cos_a = max(-1.0, min(1.0, (vx * ox + vy * oy) / (v_norm * o_norm)))
    angle = math.degrees(math.acos(cos_a))  # 0 = target pad faces IC (outward), 180 = flipped, 90 = tangential
    if angle <= 35.0:
        return "radial_pin_facing_ic", round(angle, 1)
    if angle >= 145.0:
        return "radial_pin_away_ic", round(angle, 1)
    return "tangential", round(angle, 1)


def auto_label_board(board: BoardIR) -> Dict[str, PhysicalGT]:
    """Run full physical+topological weak-labeling on a routed BoardIR."""
    comp_by_ref, net_to_comps, comp_to_nets, net_ic_pin_counts = build_board_net_index(board)
    nets = board.nets

    ics = [c for c in comp_by_ref.values() if c.category == "IC" and c.pin_count >= 3]
    ic_refs = {c.ref for c in ics}
    ic_pins_map = {ic.ref: compute_ic_intrinsic_pins(ic, nets) for ic in ics}

    # ------------------------------------------------------------------
    # Step 1: Determine true physical owner (ic, pin) for every passive
    # ------------------------------------------------------------------
    owner_info: Dict[str, Tuple[Optional[str], Optional[str], int, int, float, bool, Optional[PadInfo], Optional[PadInfo]]] = {}
    # Maps ref -> (ic_ref, pin_num, net_id, hop, dist_mm, same_layer, passive_pad, ic_pad)

    for ref, comp in comp_by_ref.items():
        if comp.category not in PASSIVE_CATS:
            continue
        pnets = comp_to_nets.get(ref, set())
        best_cand = None  # (score_dist, ic_ref, pnum, nid, hop, raw_dist, same_layer, cp, ip)

        # 1-hop direct non-GND net match
        # For pull-up / series R touching BOTH a signal net and a shared power rail, strongly prefer the signal net!
        has_sig_net = any(n in nets and not nets[n].is_power and not nets[n].is_gnd for n in pnets)
        for nid in pnets:
            ni = nets.get(nid)
            if ni is None or ni.is_gnd:
                continue
            for ic_ref in net_to_comps.get(nid, []):
                if ic_ref not in ic_refs:
                    continue
                ic = comp_by_ref[ic_ref]
                d, pnum, cp, ip = _min_dist_to_net_pad(comp, ic, nid)
                if pnum is None:
                    continue
                same_lay = (comp.layer == ic.layer)
                # Slight 0.6 mm penalty for opposite side (still allows back-side decoupling right under IC!)
                eff = d + (0.0 if same_lay else 0.6)
                # Prefer dedicated/signal net over global power rail (strongly for pull-up/feed R/FB/L!)
                if ni.is_power:
                    if comp.category in ("R", "FB", "L") and has_sig_net:
                        eff += 12.0
                    elif ni.ic_count >= 2:
                        eff += 0.35
                if best_cand is None or eff < best_cand[0]:
                    best_cand = (eff, ic_ref, pnum, nid, 1, d, same_lay, cp, ip)

        # 2-hop via 2-pin passive on low-degree signal net (if no close 1-hop IC or for XTAL/bridge caps)
        if best_cand is None or best_cand[5] > 14.0:
            for nid in pnets:
                ni = nets.get(nid)
                if ni is None or ni.is_gnd or ni.is_power or ni.global_degree > 8:
                    continue
                for mid_ref in net_to_comps.get(nid, []):
                    if mid_ref == ref or mid_ref not in comp_by_ref:
                        continue
                    mid = comp_by_ref[mid_ref]
                    if mid.category not in PASSIVE_CATS or mid.pin_count > 4:
                        continue
                    for far_nid in comp_to_nets.get(mid_ref, set()):
                        if far_nid == nid:
                            continue
                        fni = nets.get(far_nid)
                        if fni is None or fni.is_gnd or fni.is_power or fni.global_degree > 8:
                            continue
                        for ic_ref in net_to_comps.get(far_nid, []):
                            if ic_ref not in ic_refs:
                                continue
                            ic = comp_by_ref[ic_ref]
                            # Pad distance from passive to closest IC pad on far_nid
                            ic_pads = [p for p in ic.pads if p.net_id == far_nid]
                            c_pads = [p for p in comp.pads if p.net_id == nid]
                            if not ic_pads or not c_pads:
                                continue
                            d = min(_pad_distance(cp, ip) for cp in c_pads for ip in ic_pads)
                            best_ip = min(ic_pads, key=lambda ip: min(_pad_distance(cp, ip) for cp in c_pads))
                            best_cp = min(c_pads, key=lambda cp: _pad_distance(cp, best_ip))
                            same_lay = (comp.layer == ic.layer)
                            eff = d + 1.2 + (0.0 if same_lay else 0.6)
                            if best_cand is None or eff < best_cand[0]:
                                best_cand = (eff, ic_ref, best_ip.pad_num, far_nid, 2, d, same_lay, best_cp, best_ip)

        if best_cand is not None and best_cand[5] <= 22.0:
            _, ic_r, pnum, nid, hop, d, same_lay, cp, ip = best_cand
            owner_info[ref] = (ic_r, pnum, nid, hop, d, same_lay, cp, ip)
        else:
            owner_info[ref] = (None, None, 0, 0, 999.0, True, None, None)

    # ------------------------------------------------------------------
    # Step 2: Detect DC-DC Switching ICs and their switching nodes (SW/LX)
    # ------------------------------------------------------------------
    dcdc_ic_refs: Set[str] = set()
    dcdc_sw_nets: Dict[str, Set[int]] = defaultdict(set)
    dcdc_inductors: Set[str] = set()

    for ic in ics:
        ic_nets = comp_to_nets.get(ic.ref, set())
        name_matches_dcdc = bool(_DCDC_IC_RE.search(f"{ic.value} {ic.footprint}"))
        for nid in ic_nets:
            ni = nets.get(nid)
            if ni is None or ni.is_gnd or ni.is_power or ni.global_degree > 7:
                continue
            # Check for a power inductor L connected to this low-degree net and placed near this IC
            for nb_ref in net_to_comps.get(nid, []):
                nb = comp_by_ref.get(nb_ref)
                if nb is None or nb.category != "L":
                    continue
                d_l = _min_comp_pad_dist(nb, ic)
                if d_l > 16.0:
                    continue
                # Power inductor check: ind >= 0.22 uH OR physical length >= 2.3 mm (excludes tiny RF 0402 nH beads)
                is_pwr_ind = (nb.ind_h is not None and nb.ind_h >= 2.2e-7) or (nb.ind_h is None and nb.length_mm >= 2.3)
                # Far side of L goes to power rail, VOUT, or bulk cap to GND
                far_nets = [fn for fn in comp_to_nets.get(nb_ref, set()) if fn != nid]
                far_looks_pwr = False
                for fn in far_nets:
                    fni = nets.get(fn)
                    if fni is None:
                        continue
                    if fni.is_power:
                        far_looks_pwr = True
                    else:
                        # Check if far net has a cap >= 1uF (or large cap) to GND
                        for c2ref in net_to_comps.get(fn, []):
                            c2 = comp_by_ref.get(c2ref)
                            if c2 and c2.category == "C" and any(nets[x].is_gnd for x in comp_to_nets.get(c2ref, set()) if x in nets):
                                if (c2.cap_f is not None and c2.cap_f >= 1e-6) or c2.length_mm >= 2.0:
                                    far_looks_pwr = True
                if is_pwr_ind and (far_looks_pwr or name_matches_dcdc or _SW_NET_RE.search(ni.name)):
                    dcdc_ic_refs.add(ic.ref)
                    dcdc_sw_nets[ic.ref].add(nid)
                    dcdc_inductors.add(nb_ref)

    # ------------------------------------------------------------------
    # Step 3: Detect RC/LC Filter Feeds & Filtered Local Power Islands
    # ------------------------------------------------------------------
    rc_lc_feeds: Dict[str, str] = {}            # feed_ref -> reason
    filtered_power_nets: Set[int] = set()       # local island nets fed from power via R/FB/L

    for ref, comp in comp_by_ref.items():
        if comp.category not in ("R", "FB", "L") or comp.pin_count != 2:
            continue
        if ref in dcdc_inductors:
            continue
        pnets = list(comp_to_nets.get(ref, set()))
        if len(pnets) != 2:
            continue
        n1, n2 = pnets[0], pnets[1]
        ni1, ni2 = nets.get(n1), nets.get(n2)
        if ni1 is None or ni2 is None or ni1.is_gnd or ni2.is_gnd:
            continue

        # Case A: Power rail -> R/FB/L -> local filtered island (with cap to GND + IC pin)
        for pwr_n, loc_n in ((n1, n2), (n2, n1)):
            p_ni, l_ni = nets[pwr_n], nets[loc_n]
            if not p_ni.is_power:
                continue
            # Local net can be anonymous/signal OR a secondary low-degree power net (like AVDD, +3V3A)
            if l_ni.is_gnd or l_ni.global_degree > 20 or l_ni.ic_count > 3:
                continue
            # If feed is a resistor, limit to reasonable power/VREF feed resistance <= 1 kOhm (or unknown)
            if comp.category == "R" and comp.res_ohm is not None and comp.res_ohm > 1000.0:
                continue
            # Must have at least 1 cap-to-GND AND at least 1 IC on loc_n
            has_cap_gnd = False
            has_ic = False
            for nb_ref in net_to_comps.get(loc_n, []):
                if nb_ref == ref:
                    continue
                nb = comp_by_ref.get(nb_ref)
                if nb is None:
                    continue
                if nb.category == "IC":
                    has_ic = True
                elif nb.category == "C":
                    if any(nets[x].is_gnd for x in comp_to_nets.get(nb_ref, set()) if x in nets):
                        has_cap_gnd = True
            if has_cap_gnd and has_ic:
                # For L/FB between two power rails (e.g. +3V3 -> FB -> +3V3_ANA), ensure loc_n has smaller degree
                if l_ni.is_power and l_ni.global_degree >= p_ni.global_degree:
                    continue
                ic_r = owner_info.get(ref, (None,))[0]
                d_mm = owner_info.get(ref, (None, None, 0, 0, 999.0))[4]
                if ic_r is not None and d_mm <= 20.0:
                    rc_lc_feeds[ref] = (
                        f"Power {comp.category} feed ({p_ni.name} -> {l_ni.name}) feeding IC {ic_r} "
                        f"with local bypass cap(s) to GND, d={d_mm:.1f}mm"
                    )
                    filtered_power_nets.add(loc_n)
                    break

    # ------------------------------------------------------------------
    # Step 4: Detect Differential Bridge Caps & Matched Differential Pair Legs
    # ------------------------------------------------------------------
    diff_bridge_caps: Dict[str, str] = {}
    diff_pair_legs: Dict[str, Tuple[str, str, bool]] = {}  # ref -> (partner_ref, reason, symmetric)
    bridged_net_pairs: Set[Tuple[int, int]] = set()

    # 4a. Find diff_bridge_cap (2-pin C spanning two distinct non-pwr, non-gnd nets of same IC or paired legs)
    for ref, comp in comp_by_ref.items():
        if comp.category != "C" or comp.pin_count != 2:
            continue
        pnets = list(comp_to_nets.get(ref, set()))
        if len(pnets) != 2:
            continue
        n1, n2 = pnets[0], pnets[1]
        ni1, ni2 = nets.get(n1), nets.get(n2)
        if ni1 is None or ni2 is None or ni1.is_power or ni1.is_gnd or ni2.is_power or ni2.is_gnd:
            continue
        if ni1.global_degree > 8 or ni2.global_degree > 8:
            continue
        # Exclude DC-DC bootstrap caps (touching a DC-DC SW net)
        if any(n1 in sws or n2 in sws for sws in dcdc_sw_nets.values()):
            continue
        # Exclude crystal nets
        if any(comp_by_ref[r].category == "XTAL" for r in net_to_comps.get(n1, []) + net_to_comps.get(n2, []) if r in comp_by_ref):
            continue

        # Check direct 1-hop same-IC differential bridge
        ics_1 = {r for r in net_to_comps.get(n1, []) if r in ic_refs}
        ics_2 = {r for r in net_to_comps.get(n2, []) if r in ic_refs}
        common_ics = ics_1 & ics_2
        matched_reason = None

        for ic_r in common_ics:
            ic = comp_by_ref[ic_r]
            d1, p1, _, ip1 = _min_dist_to_net_pad(comp, ic, n1)
            d2, p2, _, ip2 = _min_dist_to_net_pad(comp, ic, n2)
            if ip1 is None or ip2 is None:
                continue
            pin_sep = math.hypot(ip1.local_x - ip2.local_x, ip1.local_y - ip2.local_y)
            is_adj = n2 in ic_pins_map[ic_r].get(p1, compute_ic_intrinsic_pins(ic, nets).get(p1, None)).adj_sig_net_ids if p1 in ic_pins_map[ic_r] else False
            name_diff = _are_diff_net_names(ni1.name, ni2.name)
            if (is_adj or pin_sep <= 3.5 or name_diff) and max(d1, d2) <= 14.0:
                matched_reason = (
                    f"Bridge cap across {ic_r} pins {p1}/{p2} ({ni1.name} <-> {ni2.name}), "
                    f"pin_sep={pin_sep:.2f}mm, d={min(d1, d2):.1f}mm"
                )
                break

        # Check 2-hop bridge across far ends of two matched series passives (e.g. CODER R21/R22 -> C_bridge)
        if matched_reason is None:
            if _are_diff_net_names(ni1.name, ni2.name):
                d_mm = owner_info.get(ref, (None, None, 0, 0, 999.0))[4]
                if d_mm <= 18.0:
                    matched_reason = f"Diff bridge cap across named diff nets ({ni1.name} <-> {ni2.name}), d={d_mm:.1f}mm"
            else:
                # Check if n1 has passive pA -> ic_n1 and n2 has matched passive pB -> ic_n2 on same IC adjacent pins
                for r1 in net_to_comps.get(n1, []):
                    if r1 == ref or r1 not in comp_by_ref or comp_by_ref[r1].category not in ("R", "L", "FB"):
                        continue
                    c1 = comp_by_ref[r1]
                    for r2 in net_to_comps.get(n2, []):
                        if r2 == ref or r2 == r1 or r2 not in comp_by_ref or comp_by_ref[r2].category != c1.category:
                            continue
                        c2 = comp_by_ref[r2]
                        if c1.value.lower() != c2.value.lower():
                            continue
                        ic1 = owner_info.get(r1, (None,))[0]
                        ic2 = owner_info.get(r2, (None,))[0]
                        if ic1 and ic1 == ic2:
                            p1_num = owner_info[r1][1]
                            p2_num = owner_info[r2][1]
                            if p1_num and p2_num and p1_num != p2_num:
                                ip1 = ic_pins_map[ic1].get(p1_num)
                                ip2 = ic_pins_map[ic1].get(p2_num)
                                if ip1 and ip2 and math.hypot(ip1.local_x - ip2.local_x, ip1.local_y - ip2.local_y) <= 4.0:
                                    matched_reason = (
                                        f"2-hop diff bridge cap behind matched pair {r1}/{r2} on {ic1} pins {p1_num}/{p2_num}"
                                    )
                                    break
                    if matched_reason:
                        break

        if matched_reason:
            diff_bridge_caps[ref] = matched_reason
            bridged_net_pairs.add((min(n1, n2), max(n1, n2)))

    # 4b. Find matched diff_pair_leg (pairs of identical-class/value/size 2-pin passives on adjacent IC signal pins)
    by_ic_sig_passives: Dict[str, List[Tuple[str, str, int, int]]] = defaultdict(list)
    for ref, comp in comp_by_ref.items():
        if comp.category not in ("R", "C", "L", "FB") or comp.pin_count != 2:
            continue
        if ref in dcdc_inductors or ref in rc_lc_feeds or ref in diff_bridge_caps:
            continue
        ic_r, pnum, nid, hop, d_mm, _, _, _ = owner_info.get(ref, (None, None, 0, 0, 999.0, True, None, None))
        if ic_r is None or hop != 1 or d_mm > 15.0 or pnum is None:
            continue
        ni = nets.get(nid)
        if ni is None or ni.is_power or ni.is_gnd or ni.global_degree > 6:
            continue
        other_nets = [n for n in comp_to_nets.get(ref, set()) if n != nid]
        if len(other_nets) != 1:
            continue
        far_nid = other_nets[0]
        fni = nets.get(far_nid)
        if fni is None or fni.is_power or fni.is_gnd:
            continue
        # Exclude crystal nets
        if any(comp_by_ref[r].category == "XTAL" for r in net_to_comps.get(nid, []) + net_to_comps.get(far_nid, []) if r in comp_by_ref):
            continue
        by_ic_sig_passives[ic_r].append((ref, pnum, nid, far_nid))

    for ic_r, plist in by_ic_sig_passives.items():
        ipins = ic_pins_map.get(ic_r, {})
        used_in_pair: Set[str] = set()
        for i in range(len(plist)):
            r1, p1, n1, fn1 = plist[i]
            if r1 in used_in_pair:
                continue
            c1 = comp_by_ref[r1]
            ip1 = ipins.get(p1)
            if ip1 is None:
                continue
            best_j = None
            best_score = -1.0
            for j in range(i + 1, len(plist)):
                r2, p2, n2, fn2 = plist[j]
                if r2 in used_in_pair or n1 == n2 or fn1 == fn2:
                    continue
                c2 = comp_by_ref[r2]
                if c1.category != c2.category:
                    continue
                # Same package dimensions within 20%
                if abs(c1.length_mm - c2.length_mm) > 0.25 * max(c1.length_mm, 0.5):
                    continue
                # Same electrical value
                val_match = False
                if c1.res_ohm is not None and c2.res_ohm is not None:
                    val_match = (max(c1.res_ohm, c2.res_ohm) / max(min(c1.res_ohm, c2.res_ohm), 1e-6)) <= 1.15
                elif c1.cap_f is not None and c2.cap_f is not None:
                    val_match = (max(c1.cap_f, c2.cap_f) / max(min(c1.cap_f, c2.cap_f), 1e-15)) <= 1.15
                elif c1.ind_h is not None and c2.ind_h is not None:
                    val_match = (max(c1.ind_h, c2.ind_h) / max(min(c1.ind_h, c2.ind_h), 1e-12)) <= 1.15
                elif c1.value.strip().lower() == c2.value.strip().lower() and c1.value.strip():
                    val_match = True
                if not val_match:
                    continue

                ip2 = ipins.get(p2)
                if ip2 is None:
                    continue
                pin_sep = math.hypot(ip1.local_x - ip2.local_x, ip1.local_y - ip2.local_y)
                is_adj = n2 in ip1.adj_sig_net_ids
                name_diff = _are_diff_net_names(nets[n1].name, nets[n2].name) or _are_diff_net_names(nets[fn1].name, nets[fn2].name)
                has_bridge = (
                    (min(n1, n2), max(n1, n2)) in bridged_net_pairs
                    or (min(fn1, fn2), max(fn1, fn2)) in bridged_net_pairs
                )

                # Physical pair symmetry on the real routed PCB
                pair_dist = math.hypot(c1.x - c2.x, c1.y - c2.y)
                rot_diff = abs((c1.rot_deg - c2.rot_deg) % 180.0)
                rot_diff = min(rot_diff, 180.0 - rot_diff)
                d1 = owner_info[r1][4]
                d2 = owner_info[r2][4]
                phys_sym = (pair_dist <= 5.0 and rot_diff <= 15.0 and abs(d1 - d2) <= 2.0 and c1.layer == c2.layer)

                # Must have strong differential evidence (name diff OR bridge cap OR tight adjacent-pin symmetric pair to common target)
                far_comps_1 = set(net_to_comps.get(fn1, [])) - {r1}
                far_comps_2 = set(net_to_comps.get(fn2, [])) - {r2}
                same_far_target = bool(
                    (far_comps_1 & far_comps_2)  # both go to same CONN / IC / TVS / CMC!
                )

                if name_diff and (is_adj or pin_sep <= 5.0 or phys_sym):
                    score = 3.0 + (1.0 if phys_sym else 0.0) + (1.0 if has_bridge else 0.0)
                elif has_bridge and (is_adj or pin_sep <= 4.5):
                    score = 3.5 + (1.0 if phys_sym else 0.0)
                elif is_adj and phys_sym and same_far_target and pair_dist <= 3.8:
                    # Guard against generic multi-pin bus arrays: require common target is CONN/TVS or matched cap pair
                    shared_cats = {comp_by_ref[x].category for x in (far_comps_1 & far_comps_2) if x in comp_by_ref}
                    if "TVS" in shared_cats or "CONN" in shared_cats:
                        score = 2.0
                    else:
                        continue
                else:
                    continue

                if score > best_score:
                    best_score = score
                    best_j = (j, phys_sym, name_diff, has_bridge, pair_dist)

            if best_j is not None:
                j, phys_sym, name_diff, has_bridge, pair_dist = best_j
                r2, p2, n2, fn2 = plist[j]
                used_in_pair.add(r1)
                used_in_pair.add(r2)
                ev = []
                if name_diff:
                    ev.append("diff_net_names")
                if has_bridge:
                    ev.append("diff_bridge_cap")
                if phys_sym:
                    ev.append(f"phys_symmetric(sep={pair_dist:.1f}mm)")
                ev_str = "+".join(ev)
                diff_pair_legs[r1] = (
                    r2,
                    f"Matched diff pair leg with {r2} on {ic_r}.{p1}/{p2} ({nets[n1].name}/{nets[n2].name}) [{ev_str}]",
                    phys_sym,
                )
                diff_pair_legs[r2] = (
                    r1,
                    f"Matched diff pair leg with {r1} on {ic_r}.{p2}/{p1} ({nets[n2].name}/{nets[n1].name}) [{ev_str}]",
                    phys_sym,
                )

    # ------------------------------------------------------------------
    # Step 5: Signal RC Low-Pass Filter Feed (excluding diff_pair_leg & dcdc)
    # ------------------------------------------------------------------
    for ref, comp in comp_by_ref.items():
        if ref in rc_lc_feeds or ref in dcdc_inductors or ref in diff_pair_legs:
            continue
        if comp.category not in ("R", "FB", "L") or comp.pin_count != 2:
            continue
        pnets = list(comp_to_nets.get(ref, set()))
        if len(pnets) != 2:
            continue
        n1, n2 = pnets[0], pnets[1]
        ni1, ni2 = nets.get(n1), nets.get(n2)
        if ni1 is None or ni2 is None or ni1.is_gnd or ni2.is_gnd:
            continue
        if ni1.is_power or ni2.is_power:
            continue
        # Check if one side is a low-degree local IC pin net with a cap to GND (classic 1R+1C low-pass filter!)
        for loc_n, far_n in ((n1, n2), (n2, n1)):
            l_ni = nets[loc_n]
            if l_ni.global_degree > 6:
                continue
            has_ic = any(r in ic_refs for r in net_to_comps.get(loc_n, []))
            has_cap_gnd = any(
                comp_by_ref[r].category == "C"
                and any(nets[x].is_gnd for x in comp_to_nets.get(r, set()) if x in nets)
                for r in net_to_comps.get(loc_n, [])
                if r != ref and r in comp_by_ref
            )
            if has_ic and has_cap_gnd:
                ic_r = owner_info.get(ref, (None,))[0]
                d_mm = owner_info.get(ref, (None, None, 0, 0, 999.0))[4]
                if ic_r and d_mm <= 16.0:
                    # Exclude DC-DC feedback divider (handled in Step 6)
                    if ic_r in dcdc_ic_refs:
                        continue
                    rc_lc_feeds[ref] = (
                        f"RC/LC low-pass filter {comp.category} feeding IC {ic_r} net {l_ni.name} "
                        f"with shunt cap to GND, d={d_mm:.1f}mm"
                    )
                    break

    # ------------------------------------------------------------------
    # Step 6: Assign final 10-class role labels + decoupling HF/Bulk split
    # ------------------------------------------------------------------
    # First collect all decoupling caps per (owner_ic, owner_net) to resolve borderline 1uF relative sizing
    decoup_candidates: Dict[Tuple[str, int], List[Tuple[str, Optional[float]]]] = defaultdict(list)

    def _is_decoupling_cap(ref: str, comp: ComponentInfo) -> Tuple[bool, int, str]:
        if comp.category != "C" or comp.pin_count != 2:
            return False, 0, ""
        pnets = list(comp_to_nets.get(ref, set()))
        if len(pnets) != 2:
            return False, 0, ""
        n1, n2 = pnets[0], pnets[1]
        ni1, ni2 = nets.get(n1), nets.get(n2)
        if ni1 is None or ni2 is None:
            return False, 0, ""
        if ni1.is_gnd and not ni2.is_gnd:
            hot = n2
        elif ni2.is_gnd and not ni1.is_gnd:
            hot = n1
        else:
            return False, 0, ""
        hni = nets[hot]
        # Exclude crystal load caps (checked separately before decoupling)
        if any(comp_by_ref[r].category == "XTAL" for r in net_to_comps.get(hot, []) if r in comp_by_ref):
            return False, 0, ""
        # Case 1: Power rail to GND
        if hni.is_power:
            return True, hot, f"power rail {hni.name} <-> GND"
        # Case 2: Filtered power island fed by rc_lc_filter_feed
        if hot in filtered_power_nets:
            return True, hot, f"RC/LC-filtered island {hni.name} <-> GND"
        # Case 3: Local IC VCAP / VCOM / VREF / LDO bypass cap(s) to GND
        comps_on_hot = [r for r in net_to_comps.get(hot, []) if r in comp_by_ref]
        has_ic = any(r in ic_refs for r in comps_on_hot)
        if has_ic:
            caps_on_hot = [r for r in comps_on_hot if comp_by_ref[r].category == "C"]
            non_ic_non_cap = [r for r in comps_on_hot if r not in ic_refs and comp_by_ref[r].category != "C"]
            if _CAP_ISLAND_NET_RE.search(hni.name):
                return True, hot, f"IC VREF/VCAP/VCOM net {hni.name} <-> GND"
            if len(caps_on_hot) >= 2 and len(non_ic_non_cap) == 0:
                return True, hot, f"multi-cap local IC rail {hni.name} <-> GND"
            if len(non_ic_non_cap) == 0 and (comp.cap_f is not None and comp.cap_f >= 1e-8):
                # Single >=10nF cap directly on an IC pin with no other non-cap load -> VCAP/BYP/VREF decoupling!
                return True, hot, f"dedicated IC pin bypass {hni.name} <-> GND"
            # Cap on an RC filter feed net (1R+1C filter) -> hf/bulk decoupling of that filtered pin
            if any(r in rc_lc_feeds for r in comps_on_hot):
                return True, hot, f"RC-filtered pin cap {hni.name} <-> GND"
        return False, 0, ""

    is_decoup_map: Dict[str, Tuple[int, str]] = {}
    for ref, comp in comp_by_ref.items():
        ok, hot, desc = _is_decoupling_cap(ref, comp)
        if ok:
            is_decoup_map[ref] = (hot, desc)
            ic_r = owner_info.get(ref, (None,))[0]
            if ic_r:
                decoup_candidates[(ic_r, hot)].append((ref, comp.cap_f))

    # Build final PhysicalGT dictionary for ALL non-DNP components on the board
    gt_map: Dict[str, PhysicalGT] = {}
    connectors = [c for c in comp_by_ref.values() if c.category == "CONN"]

    for ref, comp in comp_by_ref.items():
        ic_r, pnum, own_nid, hop, d_mm, same_lay, cp, ip = owner_info.get(
            ref, (None, None, 0, 0, 999.0, True, None, None)
        )
        rel_orient, rel_ang = (
            _compute_relative_orientation(comp, comp_by_ref[ic_r], ip, cp)
            if (ic_r and ic_r in comp_by_ref)
            else ("unknown", 0.0)
        )
        own_ni = nets.get(own_nid)
        is_shared_pwr = bool(
            own_ni is not None
            and own_ni.is_power
            and (own_ni.ic_count >= 2 or sum(net_ic_pin_counts.get(own_nid, {}).values()) >= 2)
        )

        # Non-passive components (IC / CONN / XTAL / OTHER) default to 'other' unless DC-DC SW diode
        if comp.category not in PASSIVE_CATS:
            # Check DC-DC SW catch/Schottky diode (2-pin OTHER touching a DC-DC SW net)
            if comp.category == "OTHER" and comp.pin_count in (2, 3):
                pnets = comp_to_nets.get(ref, set())
                sw_hit = [ic_d for ic_d, sws in dcdc_sw_nets.items() if pnets & sws]
                if sw_hit and _min_comp_pad_dist(comp, comp_by_ref[sw_hit[0]]) <= 15.0:
                    role = "dcdc_power_loop"
                    gt_map[ref] = PhysicalGT(
                        comp_ref=ref, role=role, role_idx=ROLE_TO_IDX[role], confidence=0.92,
                        reason=f"DC-DC switching/catch diode on SW net of {sw_hit[0]}",
                        owner_ic_ref=sw_hit[0], owner_pin_num=pnum, owner_net_id=own_nid,
                        owner_hop=1, pin_dist_mm=round(_min_comp_pad_dist(comp, comp_by_ref[sw_hit[0]]), 2),
                        same_layer=(comp.layer == comp_by_ref[sw_hit[0]].layer),
                    )
                    continue
            gt_map[ref] = PhysicalGT(
                comp_ref=ref, role="other", role_idx=ROLE_TO_IDX["other"], confidence=0.95,
                reason=f"Non-passive category={comp.category}",
            )
            continue

        pnets = comp_to_nets.get(ref, set())
        role = "other"
        conf = 0.75
        reason = "Unclassified passive"
        partner_ref = None
        pair_sym = False

        # Priority 1: xtal_load_cap
        xtal_hit = None
        if comp.category == "C" and comp.pin_count == 2:
            touches_gnd = any(nets[n].is_gnd for n in pnets if n in nets)
            for nid in pnets:
                ni = nets.get(nid)
                if ni is None or ni.is_gnd or ni.is_power:
                    continue
                xtals = [
                    r for r in net_to_comps.get(nid, [])
                    if r in comp_by_ref and comp_by_ref[r].category == "XTAL"
                ]
                if xtals and touches_gnd:
                    d_x = min(_min_comp_pad_dist(comp, comp_by_ref[x]) for x in xtals)
                    if d_x <= 15.0 and (comp.cap_f is None or comp.cap_f <= 2.2e-10):
                        xtal_hit = (xtals[0], ni.name, d_x)
                        break
                # Fallback: tiny pF cap (<= 68pF) to GND directly on an explicit XTAL/OSC IC pin
                if touches_gnd and comp.cap_f is not None and comp.cap_f <= 6.8e-11 and _XTAL_NET_RE.search(ni.name):
                    if any(r in ic_refs for r in net_to_comps.get(nid, [])):
                        xtal_hit = ("OSC_PIN", ni.name, d_mm)
                        break

        if xtal_hit is not None:
            role = "xtal_load_cap"
            conf = 0.97
            reason = f"XTAL load cap ({comp.value}) on {xtal_hit[1]} next to {xtal_hit[0]}, d_xtal={xtal_hit[2]:.1f}mm"

        # Priority 2: esd_protection
        elif comp.category == "TVS":
            role = "esd_protection"
            conf = 0.96
            d_conn = min((_min_comp_pad_dist(comp, cn) for cn in connectors), default=999.0)
            reason = f"TVS/ESD protection device ({comp.value}), d_conn={d_conn:.1f}mm"

        elif comp.category in ("FB", "L", "R") and connectors:
            # Check if guarding a connector signal line and placed physically closer to CONN than IC
            conn_nets = [
                n for n in pnets
                if n in nets and not nets[n].is_gnd and not nets[n].is_power
                and any(comp_by_ref[r].category == "CONN" for r in net_to_comps.get(n, []) if r in comp_by_ref)
            ]
            if conn_nets and ref not in rc_lc_feeds and ref not in dcdc_inductors and ref not in diff_pair_legs:
                # Specifically common-mode choke / ESD clamp / protection series R on external connector
                near_conns = [
                    comp_by_ref[r] for n in conn_nets for r in net_to_comps.get(n, [])
                    if r in comp_by_ref and comp_by_ref[r].category == "CONN"
                ]
                d_conn = min((_min_comp_pad_dist(comp, cn) for cn in near_conns), default=999.0)
                if comp.category in ("FB", "L") and d_conn <= 14.0 and d_conn < d_mm:
                    role = "esd_protection"
                    conf = 0.86
                    reason = f"Connector EMI/ESD choke ({comp.category} {comp.value}) placed at CONN (d_conn={d_conn:.1f}mm < d_ic={d_mm:.1f}mm)"

        # Priority 3: dcdc_power_loop
        if role == "other":
            if ref in dcdc_inductors:
                role = "dcdc_power_loop"
                conf = 0.98
                reason = f"DC-DC switching inductor ({comp.value}) on SW node of {ic_r}, d={d_mm:.1f}mm"
            elif ic_r in dcdc_ic_refs and d_mm <= 16.0:
                sws = dcdc_sw_nets[ic_r]
                ic_comp = comp_by_ref[ic_r]
                is_dedicated_dcdc = (ic_comp.pin_count <= 28) or bool(_DCDC_IC_RE.search(f"{ic_comp.value} {ic_comp.footprint}"))
                # Bootstrap cap touching SW and another non-GND pin of DC-DC IC
                if comp.category == "C" and (pnets & sws) and not any(nets[n].is_gnd for n in pnets if n in nets):
                    role = "dcdc_power_loop"
                    conf = 0.97
                    reason = f"DC-DC bootstrap cap ({comp.value}) on SW node of {ic_r}, d={d_mm:.1f}mm"
                # Snubber / COMP / SS / FB passive ONLY on dedicated DC-DC IC (<=28 pins) or explicit FB/SW net!
                elif comp.category in ("R", "C") and own_nid in nets and not nets[own_nid].is_power and not nets[own_nid].is_gnd:
                    is_fb_or_sw = bool((pnets & sws) or _FB_NET_RE.search(nets[own_nid].name))
                    # Check 2-resistor voltage divider on dedicated DC-DC IC pin (1 R to PWR/VOUT, 1 R to GND)
                    is_fb_div = False
                    if comp.category == "R" and is_dedicated_dcdc and nets[own_nid].global_degree <= 5:
                        peers_r = [
                            r2 for r2 in net_to_comps.get(own_nid, [])
                            if r2 != ref and r2 in comp_by_ref and comp_by_ref[r2].category == "R"
                        ]
                        if peers_r:
                            is_fb_div = True
                    if comp.category == "R" and (is_fb_or_sw or is_fb_div or (is_dedicated_dcdc and ic_comp.pin_count <= 16)):
                        role = "dcdc_power_loop"
                        conf = 0.93
                        reason = f"DC-DC feedback/comp/sense resistor ({comp.value}) on {ic_r}.{pnum} ({nets[own_nid].name}), d={d_mm:.1f}mm"
                    elif comp.category == "C" and is_fb_or_sw:
                        role = "dcdc_power_loop"
                        conf = 0.91
                        reason = f"DC-DC loop comp/ff/snubber cap ({comp.value}) on {ic_r}.{pnum} ({nets[own_nid].name}), d={d_mm:.1f}mm"

        # Priority 4: diff_bridge_cap
        if role == "other" and ref in diff_bridge_caps:
            role = "diff_bridge_cap"
            conf = 0.94
            reason = diff_bridge_caps[ref]

        # Priority 5: diff_pair_leg
        if role == "other" and ref in diff_pair_legs:
            role = "diff_pair_leg"
            conf = 0.93
            partner_ref, reason, pair_sym = diff_pair_legs[ref]

        # Priority 6: rc_lc_filter_feed
        if role == "other" and ref in rc_lc_feeds:
            role = "rc_lc_filter_feed"
            conf = 0.93
            reason = rc_lc_feeds[ref]

        # Priority 7: hf_decoupling / bulk_decoupling
        if role == "other" and ref in is_decoup_map:
            hot_nid, desc = is_decoup_map[ref]
            cap_f = comp.cap_f
            peers = decoup_candidates.get((ic_r, hot_nid), []) if ic_r else []
            peer_vals = [v for _, v in peers if v is not None and v > 0]
            if cap_f is not None:
                if cap_f <= 4.7e-7:
                    role = "hf_decoupling"
                    conf = 0.96
                elif cap_f >= 2.2e-6:
                    role = "bulk_decoupling"
                    conf = 0.96
                else:
                    # 1uF borderline: resolve using parallel peer caps on same rail + package size
                    if peer_vals and min(peer_vals) <= cap_f / 5.0:
                        role = "bulk_decoupling"
                        conf = 0.90
                    elif peer_vals and max(peer_vals) >= cap_f * 4.0:
                        role = "hf_decoupling"
                        conf = 0.90
                    elif comp.length_mm <= 2.3:
                        role = "hf_decoupling"
                        conf = 0.85
                    else:
                        role = "bulk_decoupling"
                        conf = 0.85
                reason = f"Decoupling cap ({comp.value}, {comp.length_mm:.1f}x{comp.width_mm:.1f}mm) on {desc}, owner={ic_r}.{pnum}, d={d_mm:.1f}mm"
            else:
                if comp.length_mm <= 2.4:
                    role = "hf_decoupling"
                else:
                    role = "bulk_decoupling"
                conf = 0.80
                reason = f"Unparsed-value decoupling cap ({comp.value}, len={comp.length_mm:.1f}mm) on {desc}, owner={ic_r}.{pnum}, d={d_mm:.1f}mm"

        # Priority 8: pull_bias_series
        if role == "other" and comp.category == "R" and comp.pin_count == 2:
            if ic_r is not None and d_mm <= 20.0:
                touches_pwr = any(nets[n].is_power for n in pnets if n in nets)
                touches_gnd = any(nets[n].is_gnd for n in pnets if n in nets)
                touches_sig = any(not nets[n].is_power and not nets[n].is_gnd for n in pnets if n in nets)
                if touches_sig:
                    if touches_pwr:
                        kind = "pull-up"
                    elif touches_gnd:
                        kind = "pull-down/bias"
                    else:
                        kind = "series/feedback"
                    role = "pull_bias_series"
                    conf = 0.92
                    reason = f"Resistor {kind} ({comp.value}) on {ic_r}.{pnum} ({nets[own_nid].name if own_nid in nets else '?'}), d={d_mm:.1f}mm"

        # Priority 9: remaining fallback -> other
        if role == "other":
            reason = f"Other passive ({comp.category} {comp.value}), owner={ic_r}, d={d_mm:.1f}mm"

        gt_map[ref] = PhysicalGT(
            comp_ref=ref,
            role=role,
            role_idx=ROLE_TO_IDX[role],
            confidence=conf,
            reason=reason,
            owner_ic_ref=ic_r,
            owner_pin_num=pnum,
            owner_net_id=own_nid,
            owner_hop=hop,
            pin_dist_mm=round(d_mm, 2),
            same_layer=same_lay,
            is_shared_power_rail=is_shared_pwr,
            rel_orientation=rel_orient,
            rel_angle_deg=rel_ang,
            pair_partner_ref=partner_ref,
            pair_symmetric=pair_sym,
        )

    # ------------------------------------------------------------------
    # Step 7: Compute series_order_rank within RC/LC filtered nets (human placement order!)
    # ------------------------------------------------------------------
    by_ic_net_members: Dict[Tuple[str, int], List[str]] = defaultdict(list)
    for ref, gt in gt_map.items():
        if gt.owner_ic_ref and gt.owner_net_id > 0 and gt.role in ("hf_decoupling", "bulk_decoupling", "rc_lc_filter_feed"):
            if gt.owner_net_id in filtered_power_nets or not nets[gt.owner_net_id].is_power:
                by_ic_net_members[(gt.owner_ic_ref, gt.owner_net_id)].append(ref)
    for key, members in by_ic_net_members.items():
        if len(members) >= 2:
            members.sort(key=lambda r: gt_map[r].pin_dist_mm)
            for rank, r in enumerate(members):
                gt_map[r].series_order_rank = rank

    return gt_map
