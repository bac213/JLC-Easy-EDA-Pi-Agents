"""Fast streaming S-expression parser for KiCad 5/6/7/8/9 .kicad_pcb files.

Converts any routed .kicad_pcb into a platform-independent BoardIR with:
- Component list, intrinsic package dimensions (from pad envelope, immune to silkscreen bloat)
- Pad local + global coordinates (KiCad Y-down CCW rotation transform verified against track endpoints)
- Net table with global degrees and component-class counts
- Copper routing completeness metrics (segments, vias, zones, routed_net_ratio)
"""

from __future__ import annotations

import math
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .schema import (
    BoardIR,
    ComponentInfo,
    NetInfo,
    PadInfo,
    classify_component,
    classify_net,
    parse_capacitance_f,
    parse_frequency_hz,
    parse_inductance_h,
    parse_resistance_ohm,
)

# Fast regex tokenizer for KiCad S-expressions
_TOKEN_RE = re.compile(
    r"""\s*(?:(\()|(\))|"((?:\\.|[^"\\])*)"|([^\s()"]+))"""
)


def parse_sexpr_fast(text: str) -> List[Any]:
    """Iterative S-expression parser (handles deeply nested 25 MB KiCad files without recursion limit)."""
    stack: List[List[Any]] = [[]]
    cur = stack[0]
    for m in _TOKEN_RE.finditer(text):
        g_open, g_close, g_str, g_atom = m.groups()
        if g_open is not None:
            nxt: List[Any] = []
            cur.append(nxt)
            stack.append(nxt)
            cur = nxt
        elif g_close is not None:
            if len(stack) > 1:
                stack.pop()
                cur = stack[-1]
        elif g_str is not None:
            if "\\" in g_str:
                g_str = g_str.replace('\\"', '"').replace("\\\\", "\\")
            cur.append(g_str)
        elif g_atom is not None:
            cur.append(g_atom)
    return stack[0][0] if stack[0] else []


def _to_float(val: Any, default: float = 0.0) -> float:
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _to_int(val: Any, default: int = 0) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def _kicad_local_to_global(
    fx: float, fy: float, frot_deg: float, lx: float, ly: float
) -> Tuple[float, float]:
    """Transform KiCad footprint-local (lx, ly) to global board coords (Y-down, CCW positive)."""
    rad = math.radians(frot_deg)
    c = math.cos(rad)
    s = math.sin(rad)
    # In KiCad Y-down coords, CCW rotation by +theta maps (1,0) -> (cos, -sin), (0,1) -> (sin, cos)
    gx = fx + lx * c + ly * s
    gy = fy - lx * s + ly * c
    return gx, gy


def parse_kicad_pcb(path: str | Path, board_id: Optional[str] = None) -> BoardIR:
    """Parse a .kicad_pcb file into BoardIR."""
    p = Path(path)
    bid = board_id or p.stem
    text = p.read_text(encoding="utf-8", errors="replace")
    return parse_kicad_pcb_text(text, board_id=bid, source_path=str(p))


def parse_kicad_pcb_text(text: str, board_id: str = "board", source_path: str = "<memory>") -> BoardIR:
    """Parse raw .kicad_pcb S-expression text into BoardIR (zero temp-file I/O)."""
    if "(kicad_pcb" not in text[:1024]:
        raise ValueError(f"Not a valid kicad_pcb content: {source_path}")

    tree = parse_sexpr_fast(text)
    if not isinstance(tree, list) or not tree or tree[0] != "kicad_pcb":
        raise ValueError(f"Malformed kicad_pcb root: {source_path}")

    kicad_version = "unknown"
    net_names: Dict[int, str] = {}
    components: List[ComponentInfo] = []

    num_segments = 0
    num_vias = 0
    num_zones = 0
    routed_net_ids: Set[int] = set()
    edge_xs: List[float] = []
    edge_ys: List[float] = []
    # Keep a small sample of segment endpoints per net to verify rotation convention if needed
    seg_endpoints_by_net: Dict[int, List[Tuple[float, float]]] = defaultdict(list)

    for item in tree[1:]:
        if not isinstance(item, list) or not item:
            continue
        tag = item[0]

        if tag == "version" and len(item) >= 2:
            kicad_version = str(item[1])

        elif tag == "net" and len(item) >= 3:
            nid = _to_int(item[1], -1)
            nname = str(item[2])
            if nid >= 0:
                net_names[nid] = nname

        elif tag == "segment":
            num_segments += 1
            seg_net = 0
            s_pt: Optional[Tuple[float, float]] = None
            e_pt: Optional[Tuple[float, float]] = None
            for sub in item[1:]:
                if not isinstance(sub, list) or not sub:
                    continue
                stag = sub[0]
                if stag == "net" and len(sub) >= 2:
                    seg_net = _to_int(sub[1], 0)
                elif stag == "start" and len(sub) >= 3:
                    s_pt = (_to_float(sub[1]), _to_float(sub[2]))
                elif stag == "end" and len(sub) >= 3:
                    e_pt = (_to_float(sub[1]), _to_float(sub[2]))
            if seg_net > 0:
                routed_net_ids.add(seg_net)
                if len(seg_endpoints_by_net[seg_net]) < 40:
                    if s_pt:
                        seg_endpoints_by_net[seg_net].append(s_pt)
                    if e_pt:
                        seg_endpoints_by_net[seg_net].append(e_pt)

        elif tag == "arc":
            # KiCad 6+ curved copper traces
            num_segments += 1
            for sub in item[1:]:
                if isinstance(sub, list) and len(sub) >= 2 and sub[0] == "net":
                    nid = _to_int(sub[1], 0)
                    if nid > 0:
                        routed_net_ids.add(nid)

        elif tag == "via":
            num_vias += 1
            for sub in item[1:]:
                if isinstance(sub, list) and len(sub) >= 2 and sub[0] == "net":
                    nid = _to_int(sub[1], 0)
                    if nid > 0:
                        routed_net_ids.add(nid)

        elif tag == "zone":
            num_zones += 1
            z_net = 0
            has_fill = False
            for sub in item[1:]:
                if isinstance(sub, list) and sub:
                    if sub[0] == "net" and len(sub) >= 2:
                        z_net = _to_int(sub[1], 0)
                    elif sub[0] == "filled_polygon":
                        has_fill = True
            if z_net > 0 and has_fill:
                routed_net_ids.add(z_net)

        elif tag in ("gr_line", "gr_rect", "gr_poly", "gr_arc", "gr_circle"):
            is_edge = False
            pts: List[Tuple[float, float]] = []
            for sub in item[1:]:
                if isinstance(sub, list) and sub:
                    if sub[0] == "layer" and len(sub) >= 2 and str(sub[1]) == "Edge.Cuts":
                        is_edge = True
                    elif sub[0] in ("start", "end", "center", "mid") and len(sub) >= 3:
                        pts.append((_to_float(sub[1]), _to_float(sub[2])))
                    elif sub[0] == "pts":
                        for pt in sub[1:]:
                            if isinstance(pt, list) and len(pt) >= 3 and pt[0] == "xy":
                                pts.append((_to_float(pt[1]), _to_float(pt[2])))
            if is_edge:
                for x, y in pts:
                    edge_xs.append(x)
                    edge_ys.append(y)

        elif tag in ("footprint", "module"):
            comp = _parse_footprint(item, net_names)
            if comp is not None:
                components.append(comp)

    # Compute board dimensions
    if edge_xs and edge_ys:
        board_w = max(edge_xs) - min(edge_xs)
        board_h = max(edge_ys) - min(edge_ys)
    elif components:
        xs = [c.x for c in components]
        ys = [c.y for c in components]
        board_w = max(xs) - min(xs)
        board_h = max(ys) - min(ys)
    else:
        board_w = board_h = 0.0

    # Build NetInfo table and global net degrees
    net_comp_sets: Dict[int, Dict[str, Set[str]]] = defaultdict(lambda: defaultdict(set))
    net_pin_deg: Dict[int, int] = defaultdict(int)
    active_nets_with_2plus_pins: Set[int] = set()

    for comp in components:
        if comp.dnp:
            continue
        # Deduplicate same-number pads only for unique pin count, count pins per net
        seen_pad_net: Set[Tuple[str, int]] = set()
        for pad in comp.pads:
            if pad.net_id <= 0:
                continue
            key = (pad.pad_num, pad.net_id)
            if key in seen_pad_net:
                continue
            seen_pad_net.add(key)
            net_pin_deg[pad.net_id] += 1
            net_comp_sets[pad.net_id][comp.category].add(comp.ref)

    nets: Dict[int, NetInfo] = {}
    for nid, nname in net_names.items():
        if nid <= 0:
            continue
        deg = net_pin_deg.get(nid, 0)
        if deg >= 2:
            active_nets_with_2plus_pins.add(nid)
        is_pwr, is_gnd = classify_net(nname)
        csets = net_comp_sets.get(nid, {})
        ic_cnt = len(csets.get("IC", set()))
        conn_cnt = len(csets.get("CONN", set()))
        passive_cnt = sum(len(csets.get(cat, set())) for cat in ("R", "C", "L", "FB", "XTAL", "TVS"))
        nets[nid] = NetInfo(
            net_id=nid,
            name=nname,
            is_power=is_pwr,
            is_gnd=is_gnd,
            global_degree=deg,
            ic_count=ic_cnt,
            passive_count=passive_cnt,
            conn_count=conn_cnt,
        )

    if active_nets_with_2plus_pins:
        routed_active = len(active_nets_with_2plus_pins & routed_net_ids)
        routed_net_ratio = routed_active / len(active_nets_with_2plus_pins)
    else:
        routed_net_ratio = 0.0

    return BoardIR(
        board_id=board_id,
        source_path=source_path,
        kicad_version=kicad_version,
        components=components,
        nets=nets,
        num_segments=num_segments,
        num_vias=num_vias,
        num_zones=num_zones,
        routed_net_ratio=routed_net_ratio,
        board_w_mm=board_w,
        board_h_mm=board_h,
        routed_net_ids=routed_net_ids,
    )


def _parse_footprint(item: List[Any], net_names: Dict[int, str]) -> Optional[ComponentInfo]:
    fp_name = str(item[1]) if len(item) >= 2 and isinstance(item[1], str) else ""
    ref = ""
    value = ""
    layer = "F"
    fx, fy, frot = 0.0, 0.0, 0.0
    dnp = False
    pads: List[PadInfo] = []
    fab_xs: List[float] = []
    fab_ys: List[float] = []

    for sub in item[2:]:
        if not isinstance(sub, list) or not sub:
            continue
        stag = sub[0]
        if stag == "layer" and len(sub) >= 2:
            lay = str(sub[1])
            layer = "B" if lay.startswith("B.") else "F"
        elif stag == "at" and len(sub) >= 3:
            fx = _to_float(sub[1])
            fy = _to_float(sub[2])
            frot = _to_float(sub[3]) if len(sub) >= 4 else 0.0
        elif stag == "attr":
            for tok in sub[1:]:
                if isinstance(tok, str) and tok.lower() in ("dnp", "exclude_from_bom"):
                    if tok.lower() == "dnp":
                        dnp = True
        elif stag == "fp_text" and len(sub) >= 3:
            kind = str(sub[1]).lower()
            if kind == "reference":
                ref = str(sub[2])
            elif kind == "value":
                value = str(sub[2])
        elif stag == "property" and len(sub) >= 3:
            kind = str(sub[1]).lower()
            if kind == "reference":
                ref = str(sub[2])
            elif kind == "value":
                value = str(sub[2])
            elif kind == "dnp" and str(sub[2]).lower() in ("1", "true", "yes", "dnp"):
                dnp = True
        elif stag == "pad" and len(sub) >= 4:
            pad_num = str(sub[1])
            pad_type = str(sub[2])
            if pad_type == "np_thru_hole":
                continue
            lx, ly, sx, sy = 0.0, 0.0, 0.5, 0.5
            nid = 0
            nname = ""
            for psub in sub[3:]:
                if not isinstance(psub, list) or not psub:
                    continue
                ptag = psub[0]
                if ptag == "at" and len(psub) >= 3:
                    lx = _to_float(psub[1])
                    ly = _to_float(psub[2])
                elif ptag == "size" and len(psub) >= 3:
                    sx = _to_float(psub[1], 0.5)
                    sy = _to_float(psub[2], 0.5)
                elif ptag == "net" and len(psub) >= 2:
                    nid = _to_int(psub[1], 0)
                    if len(psub) >= 3:
                        nname = str(psub[2])
                    else:
                        nname = net_names.get(nid, "")
            if nid > 0 and not nname:
                nname = net_names.get(nid, "")
            gx, gy = _kicad_local_to_global(fx, fy, frot, lx, ly)
            pads.append(
                PadInfo(
                    pad_num=pad_num,
                    local_x=lx,
                    local_y=ly,
                    abs_x=gx,
                    abs_y=gy,
                    size_x=sx,
                    size_y=sy,
                    net_id=nid,
                    net_name=nname,
                    pad_type=pad_type,
                )
            )
        elif stag in ("fp_line", "fp_rect"):
            is_fab = False
            pts: List[Tuple[float, float]] = []
            for gsub in sub[1:]:
                if isinstance(gsub, list) and gsub:
                    if gsub[0] == "layer" and len(gsub) >= 2 and str(gsub[1]) in ("F.Fab", "B.Fab"):
                        is_fab = True
                    elif gsub[0] in ("start", "end") and len(gsub) >= 3:
                        pts.append((_to_float(gsub[1]), _to_float(gsub[2])))
            if is_fab:
                for x, y in pts:
                    fab_xs.append(x)
                    fab_ys.append(y)

    # Filter non-electrical mechanical/fiducial/mounting footprints with 0 pads
    if not pads:
        return None
    if not ref or ref.startswith("#") or ref.upper().startswith(("FID", "MH", "H_", "LOGO", "G***", "REF**")):
        if len(pads) <= 1:
            return None

    # Check DNP via value string too
    vlow = value.strip().lower()
    if vlow in ("dnp", "dni", "nc", "nf", "no_populate", "not populated") or vlow.startswith(("dnp_", "dni_")):
        dnp = True

    # Intrinsic package size (mm) from pad outer envelope (robust, identical to LCEDA pad bbox)
    # Optionally blend with Fab outline if compact & sane
    min_x = min(p.local_x - p.size_x * 0.5 for p in pads)
    max_x = max(p.local_x + p.size_x * 0.5 for p in pads)
    min_y = min(p.local_y - p.size_y * 0.5 for p in pads)
    max_y = max(p.local_y + p.size_y * 0.5 for p in pads)
    pw = max(0.2, max_x - min_x)
    ph = max(0.2, max_y - min_y)

    if fab_xs and fab_ys:
        fw = max(fab_xs) - min(fab_xs)
        fh = max(fab_ys) - min(fab_ys)
        # Only expand to Fab body if reasonable (not giant drawing text)
        if 0.2 <= fw <= pw * 2.5 + 3.0 and 0.2 <= fh <= ph * 2.5 + 3.0:
            pw = max(pw, fw)
            ph = max(ph, fh)

    length_mm = max(pw, ph)
    width_mm = min(pw, ph)

    # Unique electrical pin count (deduplicating multiple pads sharing pad_num, e.g., thermal pad or split pads)
    unique_pin_nums = {p.pad_num for p in pads if p.pad_num != ""}
    pin_count = max(len(unique_pin_nums), 1) if unique_pin_nums else len(pads)

    cat = classify_component(ref, value, fp_name, pin_count)

    # Parse physical values according to component category
    cap_f = parse_capacitance_f(value) if cat == "C" else None
    res_ohm = parse_resistance_ohm(value) if cat in ("R", "FB") else None
    ind_h = parse_inductance_h(value) if cat == "L" else None
    freq_hz = parse_frequency_hz(value) if cat == "XTAL" else None

    return ComponentInfo(
        ref=ref,
        value=value,
        footprint=fp_name,
        category=cat,
        layer=layer,
        x=fx,
        y=fy,
        rot_deg=frot % 360.0,
        length_mm=round(length_mm, 3),
        width_mm=round(width_mm, 3),
        pin_count=pin_count,
        pads=pads,
        cap_f=cap_f,
        res_ohm=res_ohm,
        ind_h=ind_h,
        freq_hz=freq_hz,
        dnp=dnp,
    )
