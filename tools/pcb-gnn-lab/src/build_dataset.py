"""Stage 2: Parse collected .kicad_pcb boards, extract IC-centric subgraphs & GT labels,
save processed dataset, and emit a 50-sample human-readable label audit report.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import pickle
import random
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from .auto_labeler import PhysicalGT, auto_label_board
from .graph_features import (
    PASSIVE_CATS,
    build_board_net_index,
    compute_ic_intrinsic_pins,
    extract_ic_subgraph,
)
from .kicad_parser import parse_kicad_pcb
from .schema import ROLE_CLASSES, ROLE_TO_IDX


def _process_single_board(args_tuple: Tuple[str, str, Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    lab_root_str, split_name, rec = args_tuple
    lab_root = Path(lab_root_str)
    pcb_path = lab_root / rec["local_file"]
    if not pcb_path.exists():
        return None
    try:
        board = parse_kicad_pcb(pcb_path, board_id=rec["board_id"])
    except Exception:
        return None

    gt_map = auto_label_board(board)
    preindexed = build_board_net_index(board)
    comp_by_ref, net_to_comps, comp_to_nets, net_ic_pin_counts = preindexed
    ic_pins_cache: Dict[str, Any] = {}

    ics = [c for c in board.components if c.category == "IC" and c.pin_count >= 4 and not c.dnp]
    subgraphs: List[Dict[str, Any]] = []
    audit_pool: List[Dict[str, Any]] = []
    template_raw_entries: List[Dict[str, Any]] = []

    for ic in ics:
        sg = extract_ic_subgraph(
            board,
            ic.ref,
            max_nodes=96,
            preindexed=preindexed,
            ic_pins_cache=ic_pins_cache,
        )
        if sg is None or len(sg.candidates) == 0:
            continue

        n_nodes = sg.node_feats.shape[0]
        # Build per-node role labels & passive training mask
        role_labels = np.full(n_nodes, -1, dtype=np.int64)
        node_is_passive_mask = np.zeros(n_nodes, dtype=np.bool_)

        passive_count_in_sg = 0
        for ref, nidx in sg.comp_to_idx.items():
            comp = comp_by_ref.get(ref)
            gt = gt_map.get(ref)
            if comp is None or gt is None:
                continue
            # Score all passives + DC-DC SW catch diodes
            if comp.category in PASSIVE_CATS or gt.role == "dcdc_power_loop":
                role_labels[nidx] = gt.role_idx
                node_is_passive_mask[nidx] = True
                passive_count_in_sg += 1

        if passive_count_in_sg < 2:
            continue

        # Build ownership ground-truth labels for each candidate (passive, ic, pin)
        m_pairs = len(sg.candidates)
        own_labels = np.zeros(m_pairs, dtype=np.float32)
        own_valid = np.zeros(m_pairs, dtype=np.bool_)
        own_is_shared_pwr = np.zeros(m_pairs, dtype=np.bool_)
        # Group ID per passive inside this subgraph for listwise Top-1 ranking loss & eval
        passive_groups: Dict[str, List[int]] = defaultdict(list)
        for k, cand in enumerate(sg.candidates):
            passive_groups[cand.passive_ref].append(k)

        has_any_valid_own = False
        for pref, k_list in passive_groups.items():
            gt = gt_map.get(pref)
            if gt is None or gt.owner_ic_ref is None or gt.owner_pin_num is None:
                continue
            # Check if the true owner (ic, pin) is present among candidates
            pos_ks = [
                k for k in k_list
                if sg.candidates[k].ic_ref == gt.owner_ic_ref
                and sg.candidates[k].pin_num == gt.owner_pin_num
            ]
            # Fallback: if true pin was collapsed/capped, allow same IC + same net
            if not pos_ks:
                pos_ks = [
                    k for k in k_list
                    if sg.candidates[k].ic_ref == gt.owner_ic_ref
                    and sg.candidates[k].shared_net_id == gt.owner_net_id
                ]
            if not pos_ks:
                continue
            has_any_valid_own = True
            for k in k_list:
                own_valid[k] = True
                if gt.is_shared_power_rail:
                    own_is_shared_pwr[k] = True
            own_labels[pos_ks[0]] = 1.0

        # Collect rich physical audit entries & template entries for anchor IC's owned passives
        owned_passives_of_ic: List[Dict[str, Any]] = []
        for ref, nidx in sg.comp_to_idx.items():
            if not node_is_passive_mask[nidx]:
                continue
            gt = gt_map[ref]
            comp = comp_by_ref[ref]
            if gt.owner_ic_ref == ic.ref:
                owned_passives_of_ic.append(
                    {
                        "ref": ref,
                        "category": comp.category,
                        "value": comp.value,
                        "length_mm": comp.length_mm,
                        "width_mm": comp.width_mm,
                        "role": gt.role,
                        "pin_num": gt.owner_pin_num,
                        "pin_dist_mm": gt.pin_dist_mm,
                        "same_layer": gt.same_layer,
                        "rel_orientation": gt.rel_orientation,
                        "rel_angle_deg": gt.rel_angle_deg,
                        "series_order_rank": gt.series_order_rank,
                        "pair_symmetric": gt.pair_symmetric,
                        "is_shared_power_rail": gt.is_shared_power_rail,
                    }
                )
            # Sample candidate audit rows (prefer anchor-owned or interesting passives)
            if gt.owner_ic_ref == ic.ref or gt.role in ("diff_bridge_cap", "diff_pair_leg", "xtal_load_cap", "esd_protection", "dcdc_power_loop", "rc_lc_filter_feed"):
                pnets = [board.nets[n].name for n in comp_to_nets.get(ref, set()) if n in board.nets]
                audit_pool.append(
                    {
                        "split": split_name,
                        "board_id": rec["board_id"],
                        "repo": rec["repo"],
                        "license": rec["license_spdx"],
                        "anchor_ic": f"{ic.ref} ({ic.value}, {ic.pin_count}p)",
                        "comp_ref": ref,
                        "category": comp.category,
                        "value": comp.value,
                        "package_mm": f"{comp.length_mm:.2f}x{comp.width_mm:.2f}",
                        "nets": pnets[:4],
                        "role": gt.role,
                        "confidence": gt.confidence,
                        "owner": f"{gt.owner_ic_ref}.{gt.owner_pin_num}" if gt.owner_ic_ref else "None",
                        "pin_dist_mm": gt.pin_dist_mm,
                        "shared_pwr": gt.is_shared_power_rail,
                        "rel_orientation": gt.rel_orientation,
                        "series_rank": gt.series_order_rank,
                        "pair_partner": gt.pair_partner_ref,
                        "pair_sym": gt.pair_symmetric,
                        "reason": gt.reason,
                    }
                )

        if len(owned_passives_of_ic) >= 2:
            template_raw_entries.append(
                {
                    "split": split_name,
                    "board_id": rec["board_id"],
                    "repo": rec["repo"],
                    "license": rec["license_spdx"],
                    "domain_tags": rec.get("domain_tags", []),
                    "ic_ref": ic.ref,
                    "ic_value": ic.value,
                    "ic_footprint": ic.footprint,
                    "ic_pin_count": ic.pin_count,
                    "ic_length_mm": ic.length_mm,
                    "ic_width_mm": ic.width_mm,
                    "owned_passives": owned_passives_of_ic,
                    "node_feats": sg.node_feats,
                    "adj": sg.adj,
                    "pair_indices": sg.pair_indices,
                    "pair_feats": sg.pair_feats,
                }
            )

        subgraphs.append(
            {
                "board_id": rec["board_id"],
                "repo": rec["repo"],
                "split": split_name,
                "anchor_ic_ref": ic.ref,
                "node_feats": sg.node_feats,
                "adj": sg.adj,
                "pair_indices": sg.pair_indices,
                "pair_feats": sg.pair_feats,
                "role_labels": role_labels,
                "node_mask": node_is_passive_mask,
                "own_labels": own_labels,
                "own_valid": own_valid,
                "own_is_shared_pwr": own_is_shared_pwr,
                # Store candidate metadata for exact IC-level & pin-level Top-1 evaluation
                "cand_passive_refs": [c.passive_ref for c in sg.candidates],
                "cand_ic_refs": [c.ic_ref for c in sg.candidates],
                "cand_pin_nums": [c.pin_num for c in sg.candidates],
                "cand_net_ids": [c.shared_net_id for c in sg.candidates],
                "has_valid_own": has_any_valid_own,
            }
        )

    return {
        "board_id": rec["board_id"],
        "split": split_name,
        "subgraphs": subgraphs,
        "audit_pool": audit_pool,
        "template_raw": template_raw_entries,
    }


def write_label_audit_50(audit_pool: List[Dict[str, Any]], out_path: Path, seed: int = 42) -> None:
    """Emit a balanced, readable 50-sample label audit report spanning all 10 roles + shared power rails."""
    rng = random.Random(seed)
    by_role: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for row in audit_pool:
        by_role[row["role"]].append(row)

    selected: List[Dict[str, Any]] = []
    used_keys = set()

    # Guarantee 4-5 diverse samples from each of the 10 role classes (total 50)
    per_role_target = 5
    for role in ROLE_CLASSES:
        pool = list(by_role.get(role, []))
        rng.shuffle(pool)
        # Prefer diverse repos & boards, and for decoupling include shared-power-rail examples!
        seen_repos = set()
        picked = []
        # First pass: unique repos (and shared_pwr priority for first 2 decoupling rows)
        if role in ("hf_decoupling", "bulk_decoupling"):
            pool.sort(key=lambda r: (not r["shared_pwr"], rng.random()))
        for item in pool:
            k = (item["board_id"], item["comp_ref"])
            if k in used_keys:
                continue
            if item["repo"] in seen_repos and len(pool) > per_role_target * 2:
                continue
            seen_repos.add(item["repo"])
            used_keys.add(k)
            picked.append(item)
            if len(picked) >= per_role_target:
                break
        # Fill remainder if fewer unique repos
        if len(picked) < per_role_target:
            for item in pool:
                k = (item["board_id"], item["comp_ref"])
                if k in used_keys:
                    continue
                used_keys.add(k)
                picked.append(item)
                if len(picked) >= per_role_target:
                    break
        selected.extend(picked)

    # Top up to exact 50 if any rare class had < 5
    if len(selected) < 50:
        flat = list(audit_pool)
        rng.shuffle(flat)
        for item in flat:
            k = (item["board_id"], item["comp_ref"])
            if k in used_keys:
                continue
            used_keys.add(k)
            selected.append(item)
            if len(selected) >= 50:
                break
    selected = selected[:50]

    role_counts = Counter(r["role"] for r in selected)
    total_pool_counts = Counter(r["role"] for r in audit_pool)

    lines: List[str] = [
        "# Stage 2 自动弱标注 50 条抽检报告 (`label_audit_50`)",
        "",
        "> 本报告从真实已布线开源 `.kicad_pcb` 板子中按 10 类角色均衡抽样 50 条记录，用于人工复核弱标注口径、物理摆位真值（贴脚距离、串联顺序、成对对称性、相对朝向）及共享电源轨退耦归属真值。",
        "",
        "## 抽检样本分布",
        "",
        "| 角色类别 (`role`) | 抽检条数 | 全量候选池条数 | 口径摘要 |",
        "| --- | ---: | ---: | --- |",
    ]
    role_desc = {
        "hf_decoupling": "高频退耦电容（≤470nF 或 1uF 相对小容值/小封装，接电源/滤波岛与地）",
        "bulk_decoupling": "大容量储能/退耦电容（≥2.2uF 或 1uF 相对大容值/大封装，接电源/滤波岛与地）",
        "rc_lc_filter_feed": "RC/LC 电源/参考/模拟滤波串联馈电件（R/FB/L 接电源或信号，IC 侧挂对地电容）",
        "diff_pair_leg": "差分对匹配支路件（同大类/同封装/同阻容值，连同侧相邻脚，有差分名/跨接电容/物理对称佐证）",
        "diff_bridge_cap": "差分跨接电容（两脚跨接非电源非地双信号网，直连同 IC 相邻脚或串阻后级）",
        "xtal_load_cap": "晶振负载电容（接 XTAL 网络与地，≤220pF 且紧贴晶振）",
        "dcdc_power_loop": "DC-DC 开关功率环路件（SW 节点功率电感、自举电容、续流二极管、FB/COMP 环路阻容）",
        "esd_protection": "ESD/TVS 保护件（TVS/ESD 阵列或紧邻连接器侧的共模扼流/EMI 磁珠）",
        "pull_bias_series": "上下拉/偏置/串阻（IC 信号脚上拉到电源、下拉/偏置到地、或串联阻尼/反馈电阻）",
        "other": "其他外围件（单端隔直电容、杂项无源件等）",
    }
    for r in ROLE_CLASSES:
        lines.append(f"| `{r}` | {role_counts.get(r, 0)} | {total_pool_counts.get(r, 0)} | {role_desc[r]} |")

    lines.extend([
        "",
        "## 50 条明细抽检表",
        "",
        "| # | Split | Repo / Board | 器件 (类/值/尺寸mm) | 自动标签 (`role`) | 归属真值 (`IC.Pin`, 距离mm) | 共享电源轨 | 物理真值 (朝向/串联序/成对) | 网络与判定依据 |",
        "| ---: | --- | --- | --- | --- | --- | :---: | --- | --- |",
    ])

    for idx, item in enumerate(selected, 1):
        nets_str = ", ".join(item["nets"]) if item["nets"] else "-"
        phys_bits = [item["rel_orientation"]]
        if item["series_rank"] >= 0:
            phys_bits.append(f"chain#{item['series_rank']}")
        if item["pair_partner"]:
            phys_bits.append(f"pair={item['pair_partner']}{'(sym)' if item['pair_sym'] else ''}")
        phys_str = "; ".join(phys_bits)
        shared_flag = "YES" if item["shared_pwr"] else "no"
        repo_short = item["repo"]
        board_short = item["board_id"].split("__")[1][:24] if "__" in item["board_id"] else item["board_id"][:24]
        val_clean = (item["value"] or "-").replace("|", "/")[:22]
        reason_clean = item["reason"].replace("|", "/")
        nets_clean = nets_str.replace("|", "/")[:45]
        lines.append(
            f"| {idx} | `{item['split']}` | `{repo_short}` / `{board_short}` ({item['license']}) | "
            f"**{item['comp_ref']}** ({item['category']}, `{val_clean}`, {item['package_mm']}) | "
            f"`{item['role']}` ({item['confidence']:.2f}) | "
            f"`{item['owner']}` ({item['pin_dist_mm']:.1f} mm) | {shared_flag} | "
            f"{phys_str} | Nets: `{nets_clean}` — {reason_clean} |"
        )

    lines.extend([
        "",
        "## 复核关注点（供人工确认）",
        "",
        "1. **零泄漏隔离**：上述物理距离、相对朝向、串联顺序和网络名称**仅用于本阶段自动弱标注真值与审计报告**；输入到 GNN / ONNX 的 `node_feats` 与 `pair_feats` 严格不含任何无源件坐标或网络名字符串。",
        "2. **1 uF 临界电容归类**：优先参考同 IC 同网络并联电容的相对容值差（差 ≥4–5 倍时自动区分 HF/Bulk），无对照时按封装尺寸（≤2.3 mm 为 HF，>2.3 mm 为 Bulk）兜底。",
        "3. **共享电源轨退耦归属**：当电源轨被多颗 IC 或多引脚共用时，真值严格取人类工程师实际布板焊盘中心距最近的同网 `(IC, Pin)`（背面退耦计 0.6 mm 轻微换层惩罚）。",
        "",
    ])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Build IC-centric subgraph dataset and 50-sample audit report.")
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    lab_root = Path(__file__).resolve().parent.parent
    manifest = json.loads((lab_root / "data" / "manifest.json").read_text(encoding="utf-8"))
    splits = json.loads((lab_root / "data" / "splits.json").read_text(encoding="utf-8"))

    board_to_split: Dict[str, str] = {}
    for sp, bids in splits["board_splits"].items():
        for bid in bids:
            board_to_split[bid] = sp

    tasks = [
        (str(lab_root), board_to_split[rec["board_id"]], rec)
        for rec in manifest["boards"]
        if rec["board_id"] in board_to_split
    ]

    t0 = time.time()
    by_split: Dict[str, List[Dict[str, Any]]] = {"train": [], "val": [], "test": []}
    audit_pool: List[Dict[str, Any]] = []
    template_raw: List[Dict[str, Any]] = []
    parsed_boards = 0

    with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers) as ex:
        for res in ex.map(_process_single_board, tasks):
            if res is None:
                continue
            parsed_boards += 1
            by_split[res["split"]].extend(res["subgraphs"])
            audit_pool.extend(res["audit_pool"])
            template_raw.extend(res["template_raw"])

    proc_dir = lab_root / "data" / "processed"
    proc_dir.mkdir(parents=True, exist_ok=True)
    for sp in ("train", "val", "test"):
        with (proc_dir / f"{sp}_subgraphs.pkl").open("wb") as f:
            pickle.dump(by_split[sp], f, protocol=pickle.HIGHEST_PROTOCOL)

    with (proc_dir / "template_raw.pkl").open("wb") as f:
        pickle.dump(template_raw, f, protocol=pickle.HIGHEST_PROTOCOL)

    # Emit 50-sample audit report
    audit_path = lab_root / "reports" / "label_audit_50.md"
    write_label_audit_50(audit_pool, audit_path, seed=args.seed)

    # Print rich dataset statistics
    stats: Dict[str, Any] = {
        "parsed_boards": parsed_boards,
        "elapsed_sec": round(time.time() - t0, 1),
        "splits": {},
    }
    print(f"\n=== Stage 2 Dataset Build Complete ({parsed_boards} boards, {stats['elapsed_sec']}s) ===", flush=True)
    for sp in ("train", "val", "test"):
        sgs = by_split[sp]
        role_cnt = Counter()
        total_pairs = 0
        shared_pwr_groups = 0
        for sg in sgs:
            mask = sg["node_mask"]
            for lbl in sg["role_labels"][mask]:
                role_cnt[ROLE_CLASSES[int(lbl)]] += 1
            total_pairs += int(sg["own_valid"].sum())
            # Count shared-power passive groups with >=2 candidates
            by_p = defaultdict(list)
            for k, pref in enumerate(sg["cand_passive_refs"]):
                if sg["own_valid"][k] and sg["own_is_shared_pwr"][k]:
                    by_p[pref].append(k)
            shared_pwr_groups += sum(1 for ks in by_p.values() if len(ks) >= 2 and sg["own_labels"][ks].sum() == 1.0)
        stats["splits"][sp] = {
            "subgraphs": len(sgs),
            "labeled_passives": sum(role_cnt.values()),
            "valid_ownership_pairs": total_pairs,
            "shared_pwr_ranking_groups": shared_pwr_groups,
            "role_counts": {r: role_cnt.get(r, 0) for r in ROLE_CLASSES},
        }
        print(
            f"[{sp:5s}] subgraphs={len(sgs):4d} | labeled_passives={sum(role_cnt.values()):6d} "
            f"| valid_own_pairs={total_pairs:7d} | shared_pwr_groups={shared_pwr_groups:5d}",
            flush=True,
        )
        print("        roles:", {r: role_cnt.get(r, 0) for r in ROLE_CLASSES}, flush=True)

    (proc_dir / "dataset_stats.json").write_text(json.dumps(stats, indent=2), encoding="utf-8")
    print(f"Wrote 50-sample label audit report -> {audit_path}", flush=True)


if __name__ == "__main__":
    main()
