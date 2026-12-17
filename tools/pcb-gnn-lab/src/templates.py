"""Stage 2/3: Build High-Quality Local Subgraph Topology Template Library & Vector Index (< 3 MB).

Mines canonical IC peripheral topologies strictly from train+val boards (zero test leakage!) across
5 target families:
1. audio_codec        (Audio Codec / DAC / ADC: diff inputs + bridge cap + RC/LC filter + VCOM/AVDD)
2. mcu_xtal_decoupling (MCU + XTAL/load caps + multi-pin HF/Bulk decoupling + pull-ups)
3. dcdc_buck_boost    (DC-DC Buck/Boost/PMIC switching inductor + bootstrap + FB divider + bulk caps)
4. usb_esd_interface  (USB / CAN / Ethernet / RS485 interface + TVS/ESD + series legs + EMI choke)
5. opamp_adc_frontend (Op-Amp / Instrumentation / ADC analog frontend + RC filter + gain/bias + decoupling)

Outputs:
- artifacts/templates.jsonl      (human-readable canonical templates + relative orientation/distance stats)
- artifacts/template_index.npz   (L2-normalized 64-dim GNN embeddings + structural vectors for fast k-NN retrieval)
Total combined size strictly < 3 MB.
"""

from __future__ import annotations

import argparse
import json
import pickle
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import onnxruntime as ort

from .schema import ROLE_CLASSES

_AUDIO_RE = re.compile(
    r"(ak55|ak44|ak45|ak46|cs43|cs42|cs53|wm89|wm87|pcm1|pcm5|pcm4|tlv320|es90|adau|max98|tpa3|tpa6|uda1|codec|coder|audio|dac|synth)",
    re.IGNORECASE,
)
_MCU_RE = re.compile(
    r"(stm32|rp2040|esp32|nrf52|nrf53|atmega|attiny|samd|sam4|lpc1|lpc4|pic1|pic2|pic3|msp430|ch32|gd32|teensy|mk20|imxrt|kinetis|mcu|fpga|ice40|ecp5)",
    re.IGNORECASE,
)
_DCDC_RE = re.compile(
    r"(tps5|tps6|tps4|mp15|mp23|mp24|mp14|lm25|lm26|lmr1|lmr3|xl40|xl60|sy80|sy81|sy82|mt3608|rt80|rt82|lt34|lt86|ltc3|aoz1|ap62|ap63|mcp16|max17|bq24|bq25|buck|boost|dcdc|pmic)",
    re.IGNORECASE,
)
_USB_ESD_RE = re.compile(
    r"(ch340|cp210|ft232|ft2232|usb33|tusb|fusb|usblc|sn65|max485|tja105|mcp251|mcp255|lan87|w5500|dp83|ksz8|usb|can|eth|rs485|uart|phy)",
    re.IGNORECASE,
)
_OPAMP_ADC_RE = re.compile(
    r"(opa1|opa2|opa4|opa16|lm358|lm324|tl07|tl08|ne553|mcp60|ad8|ad7|ads1|ads8|ina1|ina2|ina3|ltc2|max4|mcp32|mcp34|hx711|opamp|amp|adc|sensor)",
    re.IGNORECASE,
)


def classify_template_family(entry: Dict[str, Any]) -> Tuple[Optional[str], float]:
    """Assign template family + quality score based on IC semantics + actual peripheral topology."""
    ic_txt = f"{entry['ic_value']} {entry['ic_footprint']} {entry['ic_ref']}"
    dom_tags = set(entry.get("domain_tags", []))
    passives = entry["owned_passives"]
    rcnt = Counter(p["role"] for p in passives)
    n_p = len(passives)
    if n_p < 3:
        return None, 0.0

    scores: Dict[str, float] = {}

    # 1. Audio Codec / ADC / DAC
    s_audio = 0.0
    if _AUDIO_RE.search(ic_txt):
        s_audio += 5.0
    if "audio_codec" in dom_tags:
        s_audio += 1.5
    if rcnt["rc_lc_filter_feed"] >= 1 and (rcnt["hf_decoupling"] + rcnt["bulk_decoupling"]) >= 2:
        s_audio += 2.5
    if rcnt["diff_pair_leg"] >= 2 or rcnt["diff_bridge_cap"] >= 1:
        s_audio += 3.0
    if entry["ic_pin_count"] >= 16 and s_audio >= 4.0:
        scores["audio_codec"] = s_audio + min(3.0, 0.2 * n_p)

    # 2. DC-DC Buck / Boost
    s_dcdc = 0.0
    if rcnt["dcdc_power_loop"] >= 2:
        s_dcdc += 6.0
    elif rcnt["dcdc_power_loop"] == 1:
        s_dcdc += 3.5
    if _DCDC_RE.search(ic_txt):
        s_dcdc += 3.5
    if "dcdc_power" in dom_tags:
        s_dcdc += 1.0
    if rcnt["bulk_decoupling"] >= 1:
        s_dcdc += 1.5
    if s_dcdc >= 4.5:
        scores["dcdc_buck_boost"] = s_dcdc + min(2.5, 0.2 * n_p)

    # 3. MCU Crystal + Decoupling
    s_mcu = 0.0
    if rcnt["xtal_load_cap"] >= 2:
        s_mcu += 5.0
    elif rcnt["xtal_load_cap"] == 1:
        s_mcu += 2.5
    if _MCU_RE.search(ic_txt):
        s_mcu += 4.0
    if entry["ic_pin_count"] >= 24 and (rcnt["hf_decoupling"] >= 3):
        s_mcu += 3.0
    if rcnt["pull_bias_series"] >= 2:
        s_mcu += 1.0
    if s_mcu >= 5.0:
        scores["mcu_xtal_decoupling"] = s_mcu + min(3.0, 0.15 * n_p)

    # 4. USB / ESD / Interface
    s_usb = 0.0
    if rcnt["esd_protection"] >= 1:
        s_usb += 4.5
    if _USB_ESD_RE.search(ic_txt):
        s_usb += 4.0
    if "usb_esd" in dom_tags:
        s_usb += 1.5
    if rcnt["diff_pair_leg"] >= 2:
        s_usb += 2.0
    if s_usb >= 4.0:
        scores["usb_esd_interface"] = s_usb + min(2.0, 0.2 * n_p)

    # 5. Op-Amp / ADC Analog Frontend
    s_op = 0.0
    if _OPAMP_ADC_RE.search(ic_txt):
        s_op += 5.0
    if "analog_adc" in dom_tags and entry["ic_pin_count"] <= 32:
        s_op += 1.5
    if rcnt["rc_lc_filter_feed"] >= 1 or rcnt["diff_bridge_cap"] >= 1:
        s_op += 2.5
    if rcnt["pull_bias_series"] >= 2 and (rcnt["hf_decoupling"] >= 1):
        s_op += 2.0
    if s_op >= 4.0:
        scores["opamp_adc_frontend"] = s_op + min(2.5, 0.2 * n_p)

    if not scores:
        return None, 0.0
    best_fam = max(scores, key=lambda k: scores[k])
    return best_fam, scores[best_fam]


def summarize_orientation_and_distance_stats(passives: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Extract compact, reusable relative orientation & placement distance statistics per role."""
    by_role_dists: Dict[str, List[float]] = defaultdict(list)
    by_role_orient: Dict[str, Counter] = defaultdict(Counter)
    same_layer_cnt = 0
    chain_ordered = 0
    chain_total = 0
    sym_pairs = 0

    for p in passives:
        role = p["role"]
        by_role_dists[role].append(float(p["pin_dist_mm"]))
        by_role_orient[role][p["rel_orientation"]] += 1
        if p.get("same_layer", True):
            same_layer_cnt += 1
        if p.get("series_order_rank", -1) >= 0:
            chain_total += 1
            if role == "hf_decoupling" and p["series_order_rank"] == 0:
                chain_ordered += 1
        if p.get("pair_symmetric", False):
            sym_pairs += 1

    role_stats: Dict[str, Any] = {}
    for role, dists in sorted(by_role_dists.items()):
        dists_s = sorted(dists)
        n = len(dists_s)
        orient_c = by_role_orient[role]
        orient_tot = max(1, sum(orient_c.values()))
        role_stats[role] = {
            "count": n,
            "dist_mm_median": round(dists_s[n // 2], 2),
            "dist_mm_p25": round(dists_s[max(0, n // 4)], 2),
            "dist_mm_p75": round(dists_s[min(n - 1, (3 * n) // 4)], 2),
            "orient_dist": {k: round(v / orient_tot, 3) for k, v in orient_c.items()},
        }

    return {
        "total_owned_passives": len(passives),
        "same_layer_ratio": round(same_layer_cnt / max(1, len(passives)), 3),
        "hf_first_in_rc_chain_hits": chain_ordered,
        "rc_chain_members": chain_total,
        "symmetric_pair_members": sym_pairs,
        "per_role_placement": role_stats,
    }


def build_template_library(
    template_raw: List[Dict[str, Any]],
    onnx_path: Path,
    out_jsonl: Path,
    out_index_npz: Path,
    max_per_family: int = 120,
) -> Dict[str, Any]:
    """Mine canonical templates (train+val only!), encode with ONNX GNN, and save < 3 MB artifacts."""
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])

    by_family: Dict[str, List[Tuple[float, Dict[str, Any]]]] = defaultdict(list)
    for entry in template_raw:
        # Strictly exclude test split from template library to prevent any retrieval leakage!
        if entry.get("split") == "test":
            continue
        if entry["pair_feats"].shape[0] == 0:
            continue
        fam, score = classify_template_family(entry)
        if fam is not None:
            by_family[fam].append((score, entry))

    templates: List[Dict[str, Any]] = []
    embeddings: List[np.ndarray] = []
    role_hists: List[np.ndarray] = []
    family_stats: Dict[str, Any] = {}

    families = [
        "audio_codec",
        "mcu_xtal_decoupling",
        "dcdc_buck_boost",
        "usb_esd_interface",
        "opamp_adc_frontend",
    ]

    tid = 0
    for fam in families:
        cands = sorted(by_family.get(fam, []), key=lambda x: -x[0])
        # Diversify across repos (at most 5 templates per repo per family)
        repo_cnt: Counter = Counter()
        picked: List[Tuple[float, Dict[str, Any]]] = []
        for score, entry in cands:
            if repo_cnt[entry["repo"]] >= 5:
                continue
            repo_cnt[entry["repo"]] += 1
            picked.append((score, entry))
            if len(picked) >= max_per_family:
                break

        fam_orient_agg: Dict[str, Counter] = defaultdict(Counter)
        fam_dist_agg: Dict[str, List[float]] = defaultdict(list)

        for score, entry in picked:
            _, _, g_emb = sess.run(
                None,
                {
                    "node_feats": entry["node_feats"],
                    "adj": entry["adj"],
                    "pair_indices": entry["pair_indices"],
                    "pair_feats": entry["pair_feats"],
                },
            )
            g_emb = np.asarray(g_emb, dtype=np.float32)
            norm = float(np.linalg.norm(g_emb)) + 1e-8
            g_emb = g_emb / norm

            rcnt = Counter(p["role"] for p in entry["owned_passives"])
            r_vec = np.array([rcnt.get(r, 0) for r in ROLE_CLASSES], dtype=np.float32)
            if r_vec.sum() > 0:
                r_vec = r_vec / np.linalg.norm(r_vec)

            p_stats = summarize_orientation_and_distance_stats(entry["owned_passives"])
            for p in entry["owned_passives"]:
                fam_orient_agg[p["role"]][p["rel_orientation"]] += 1
                fam_dist_agg[p["role"]].append(float(p["pin_dist_mm"]))

            # Compact canonical peripheral topology list (top 16 key passives sorted by distance)
            compact_parts = []
            for p in sorted(entry["owned_passives"], key=lambda x: x["pin_dist_mm"])[:16]:
                compact_parts.append(
                    {
                        "cat": p["category"],
                        "role": p["role"],
                        "val": (p["value"] or "")[:18],
                        "pkg_mm": [p["length_mm"], p["width_mm"]],
                        "dist_mm": p["pin_dist_mm"],
                        "orient": p["rel_orientation"],
                        "rank": p["series_order_rank"],
                        "sym": p["pair_symmetric"],
                    }
                )

            tpl = {
                "template_id": f"{fam}_{tid:04d}",
                "family": fam,
                "quality_score": round(score, 2),
                "source_repo": entry["repo"],
                "license": entry["license"],
                "ic": {
                    "value": (entry["ic_value"] or "")[:36],
                    "pin_count": entry["ic_pin_count"],
                    "pkg_mm": [entry["ic_length_mm"], entry["ic_width_mm"]],
                },
                "role_counts": {r: int(rcnt[r]) for r in ROLE_CLASSES if rcnt[r] > 0},
                "placement_stats": p_stats,
                "canonical_passives": compact_parts,
            }
            templates.append(tpl)
            embeddings.append(g_emb)
            role_hists.append(r_vec)
            tid += 1

        # Aggregate family-level placement priors
        fam_summary = {}
        for r, dists in sorted(fam_dist_agg.items()):
            ds = sorted(dists)
            oc = fam_orient_agg[r]
            ot = max(1, sum(oc.values()))
            fam_summary[r] = {
                "samples": len(ds),
                "median_dist_mm": round(ds[len(ds) // 2], 2),
                "radial_inward_pct": round(100.0 * oc.get("radial_pin_facing_ic", 0) / ot, 1),
                "radial_outward_pct": round(100.0 * oc.get("radial_pin_away_ic", 0) / ot, 1),
                "tangential_pct": round(100.0 * oc.get("tangential", 0) / ot, 1),
            }
        family_stats[fam] = {
            "num_templates": len(picked),
            "unique_repos": len(repo_cnt),
            "role_priors": fam_summary,
        }

    out_jsonl.parent.mkdir(parents=True, exist_ok=True)
    with out_jsonl.open("w", encoding="utf-8") as f:
        for tpl in templates:
            f.write(json.dumps(tpl, ensure_ascii=False) + "\n")

    emb_mat = np.stack(embeddings, axis=0).astype(np.float32) if embeddings else np.zeros((0, 64), dtype=np.float32)
    hist_mat = np.stack(role_hists, axis=0).astype(np.float32) if role_hists else np.zeros((0, len(ROLE_CLASSES)), dtype=np.float32)
    tpl_ids = np.array([t["template_id"] for t in templates])
    tpl_fams = np.array([t["family"] for t in templates])

    np.savez_compressed(
        out_index_npz,
        embeddings=emb_mat,
        role_hists=hist_mat,
        template_ids=tpl_ids,
        families=tpl_fams,
    )

    jsonl_bytes = out_jsonl.stat().st_size
    npz_bytes = out_index_npz.stat().st_size
    total_mb = (jsonl_bytes + npz_bytes) / (1024.0 * 1024.0)

    summary = {
        "total_templates": len(templates),
        "jsonl_bytes": jsonl_bytes,
        "index_npz_bytes": npz_bytes,
        "total_mb": round(total_mb, 3),
        "under_3mb": total_mb < 3.0,
        "family_stats": family_stats,
    }
    return summary


def query_templates(
    query_emb: np.ndarray,
    query_role_hist: np.ndarray,
    index_npz_path: Path,
    templates_jsonl_path: Path,
    top_k: int = 5,
) -> List[Dict[str, Any]]:
    """Hybrid cosine similarity retrieval combining 64-d GNN embedding + role histogram."""
    data = np.load(index_npz_path, allow_pickle=False)
    embs = data["embeddings"]
    hists = data["role_hists"]
    if embs.shape[0] == 0:
        return []

    q_e = query_emb / (np.linalg.norm(query_emb) + 1e-8)
    q_h = query_role_hist / (np.linalg.norm(query_role_hist) + 1e-8)

    sim_e = embs @ q_e
    sim_h = hists @ q_h
    score = 0.65 * sim_e + 0.35 * sim_h
    top_idx = np.argsort(-score)[:top_k]

    all_tpls = [json.loads(line) for line in templates_jsonl_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    results = []
    for idx in top_idx:
        tpl = all_tpls[int(idx)]
        results.append(
            {
                "rank": len(results) + 1,
                "score": round(float(score[idx]), 4),
                "gnn_emb_cos": round(float(sim_e[idx]), 4),
                "role_hist_cos": round(float(sim_h[idx]), 4),
                "template_id": tpl["template_id"],
                "family": tpl["family"],
                "ic": tpl["ic"],
                "source_repo": tpl["source_repo"],
                "license": tpl["license"],
                "role_counts": tpl["role_counts"],
                "placement_stats": tpl["placement_stats"],
            }
        )
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Build local topology template library and vector index.")
    parser.add_argument("--max-per-family", type=int, default=120)
    args = parser.parse_args()

    lab_root = Path(__file__).resolve().parent.parent
    with (lab_root / "data" / "processed" / "template_raw.pkl").open("rb") as f:
        template_raw = pickle.load(f)

    summary = build_template_library(
        template_raw=template_raw,
        onnx_path=lab_root / "artifacts" / "subcircuit_gnn.onnx",
        out_jsonl=lab_root / "artifacts" / "templates.jsonl",
        out_index_npz=lab_root / "artifacts" / "template_index.npz",
        max_per_family=args.max_per_family,
    )
    (lab_root / "artifacts" / "template_summary.json").write_text(
        json.dumps(summary, indent=2), encoding="utf-8"
    )
    print("=== Template Library Summary ===", flush=True)
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
