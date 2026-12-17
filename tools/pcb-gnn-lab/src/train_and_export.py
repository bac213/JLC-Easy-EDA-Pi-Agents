"""Stage 3: Train Lightweight Dense SubcircuitGNN on CUDA, evaluate vs Rule Baseline,
and export tract-onnx-compatible ONNX opset 17 model (< 5 MB, < 5 ms CPU, < 1e-4 precision).
"""

from __future__ import annotations

import argparse
import json
import math
import pickle
import random
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from sklearn.metrics import classification_report, confusion_matrix, f1_score, roc_auc_score

from .model import SubcircuitGNN, count_parameters
from .rule_baseline import predict_rules_on_subgraph
from .schema import NODE_FEAT_DIM, NUM_RELATIONS, NUM_ROLES, PAIR_FEAT_DIM, ROLE_CLASSES

# Strictly standard ONNX opset 17 ops supported by pure-Rust tract-onnx
TRACT_SAFE_OPS = {
    "MatMul", "Gemm", "Add", "Sub", "Mul", "Div", "Sqrt", "Pow",
    "Sigmoid", "Relu", "Tanh", "Softmax",
    "ReduceMean", "ReduceSum", "Concat", "Gather", "Slice",
    "Squeeze", "Unsqueeze", "Reshape", "Transpose", "Shape",
    "Constant", "Cast", "Clip", "Where", "Identity",
}


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def collate_block_diagonal(
    batch: List[Dict[str, Any]],
    device: torch.device,
) -> Dict[str, Any]:
    """Pack a list of variable-size subgraphs into one exact block-diagonal dense graph."""
    n_tot = sum(sg["node_feats"].shape[0] for sg in batch)
    m_tot = sum(sg["pair_feats"].shape[0] for sg in batch)

    node_feats = np.zeros((n_tot, NODE_FEAT_DIM), dtype=np.float32)
    adj = np.zeros((NUM_RELATIONS, n_tot, n_tot), dtype=np.float32)
    pair_indices = np.zeros((max(m_tot, 1), 3), dtype=np.int64)
    pair_feats = np.zeros((max(m_tot, 1), PAIR_FEAT_DIM), dtype=np.float32)

    role_labels = np.full(n_tot, -1, dtype=np.int64)
    node_mask = np.zeros(n_tot, dtype=np.bool_)
    own_labels = np.zeros(max(m_tot, 1), dtype=np.float32)
    own_valid = np.zeros(max(m_tot, 1), dtype=np.bool_)
    own_shared = np.zeros(max(m_tot, 1), dtype=np.bool_)

    # Vectorized ranking tensors (built on CPU in collate -> 1 single GPU op per batch!)
    # 1. Exact candidate (IC, Pin) ranking groups: (global_ks, target_pos, weight)
    pin_groups_raw: List[Tuple[List[int], int, float]] = []
    # 2. IC-level ranking groups (passive with >=2 distinct candidate ICs):
    #    (list_of_ic_pin_lists, true_ic_pos, weight)
    ic_groups_raw: List[Tuple[List[List[int]], int, float]] = []
    # Graph slices for contrastive/role-histogram embedding supervision
    graph_slices: List[Tuple[int, int, np.ndarray]] = []

    n_off = 0
    m_off = 0
    for sg in batch:
        n = sg["node_feats"].shape[0]
        m = sg["pair_feats"].shape[0]

        node_feats[n_off : n_off + n] = sg["node_feats"]
        adj[:, n_off : n_off + n, n_off : n_off + n] = sg["adj"]
        role_labels[n_off : n_off + n] = sg["role_labels"]
        node_mask[n_off : n_off + n] = sg["node_mask"]

        hist = np.zeros(NUM_ROLES, dtype=np.float32)
        valid_r = sg["role_labels"][sg["node_mask"]]
        for r in valid_r:
            if 0 <= r < NUM_ROLES:
                hist[int(r)] += 1.0
        if hist.sum() > 0:
            hist = hist / hist.sum()
        graph_slices.append((n_off, n_off + n, hist))

        if m > 0:
            pair_indices[m_off : m_off + m] = sg["pair_indices"] + n_off
            pair_feats[m_off : m_off + m] = sg["pair_feats"]
            own_labels[m_off : m_off + m] = sg["own_labels"]
            own_valid[m_off : m_off + m] = sg["own_valid"]
            own_shared[m_off : m_off + m] = sg["own_is_shared_pwr"]

            by_p: Dict[str, List[int]] = defaultdict(list)
            for k, pref in enumerate(sg["cand_passive_refs"]):
                if sg["own_valid"][k]:
                    by_p[pref].append(k)
            for pref, ks in by_p.items():
                if len(ks) < 2:
                    continue
                pos_positions = [idx for idx, k in enumerate(ks) if sg["own_labels"][k] > 0.5]
                if len(pos_positions) != 1:
                    continue
                true_k = ks[pos_positions[0]]
                true_ic = sg["cand_ic_refs"][true_k]
                is_sh = bool(sg["own_is_shared_pwr"][true_k])
                global_ks = [m_off + k for k in ks]
                pin_groups_raw.append((global_ks, pos_positions[0], 1.6 if is_sh else 1.0))

                # Group candidates by distinct IC for IC-level smooth-max ranking loss!
                by_ic: Dict[str, List[int]] = defaultdict(list)
                for k in ks:
                    by_ic[sg["cand_ic_refs"][k]].append(m_off + k)
                if len(by_ic) >= 2:
                    ic_order = list(by_ic.keys())
                    true_ic_pos = ic_order.index(true_ic)
                    ic_pin_lists = [by_ic[ic_r] for ic_r in ic_order]
                    ic_groups_raw.append((ic_pin_lists, true_ic_pos, 2.2 if is_sh else 1.2))

        n_off += n
        m_off += m

    # Pack pin_groups_raw into padded tensors [G_p, K_p]
    if pin_groups_raw:
        gp = len(pin_groups_raw)
        kp = max(len(g[0]) for g in pin_groups_raw)
        pin_idx = np.zeros((gp, kp), dtype=np.int64)
        pin_mask = np.zeros((gp, kp), dtype=np.bool_)
        pin_tgt = np.zeros(gp, dtype=np.int64)
        pin_w = np.zeros(gp, dtype=np.float32)
        for i, (gks, tpos, w) in enumerate(pin_groups_raw):
            L = len(gks)
            pin_idx[i, :L] = gks
            pin_mask[i, :L] = True
            pin_tgt[i] = tpos
            pin_w[i] = w
        pin_pack = (
            torch.from_numpy(pin_idx).to(device),
            torch.from_numpy(pin_mask).to(device),
            torch.from_numpy(pin_tgt).to(device),
            torch.from_numpy(pin_w).to(device),
        )
    else:
        pin_pack = None

    # Pack ic_groups_raw into padded tensors [G_ic, C_max, P_max]
    if ic_groups_raw:
        gic = len(ic_groups_raw)
        cmax = max(len(g[0]) for g in ic_groups_raw)
        pmax = max(len(pl) for g in ic_groups_raw for pl in g[0])
        ic_idx = np.zeros((gic, cmax, pmax), dtype=np.int64)
        ic_pmask = np.zeros((gic, cmax, pmax), dtype=np.bool_)
        ic_cmask = np.zeros((gic, cmax), dtype=np.bool_)
        ic_tgt = np.zeros(gic, dtype=np.int64)
        ic_w = np.zeros(gic, dtype=np.float32)
        for i, (ic_lists, tpos, w) in enumerate(ic_groups_raw):
            for c_i, pl in enumerate(ic_lists):
                ic_cmask[i, c_i] = True
                L = len(pl)
                ic_idx[i, c_i, :L] = pl
                ic_pmask[i, c_i, :L] = True
            ic_tgt[i] = tpos
            ic_w[i] = w
        ic_pack = (
            torch.from_numpy(ic_idx).to(device),
            torch.from_numpy(ic_pmask).to(device),
            torch.from_numpy(ic_cmask).to(device),
            torch.from_numpy(ic_tgt).to(device),
            torch.from_numpy(ic_w).to(device),
        )
    else:
        ic_pack = None

    return {
        "node_feats": torch.from_numpy(node_feats).to(device),
        "adj": torch.from_numpy(adj).to(device),
        "pair_indices": torch.from_numpy(pair_indices).to(device),
        "pair_feats": torch.from_numpy(pair_feats).to(device),
        "role_labels": torch.from_numpy(role_labels).to(device),
        "node_mask": torch.from_numpy(node_mask).to(device),
        "own_labels": torch.from_numpy(own_labels).to(device),
        "own_valid": torch.from_numpy(own_valid).to(device),
        "own_shared": torch.from_numpy(own_shared).to(device),
        "pin_pack": pin_pack,
        "ic_pack": ic_pack,
        "graph_slices": graph_slices,
        "m_tot": m_tot,
    }


def compute_class_weights(train_sgs: List[Dict[str, Any]], device: torch.device) -> torch.Tensor:
    counts = np.zeros(NUM_ROLES, dtype=np.float64)
    for sg in train_sgs:
        lbls = sg["role_labels"][sg["node_mask"]]
        for r in lbls:
            if 0 <= r < NUM_ROLES:
                counts[int(r)] += 1.0
    total = counts.sum()
    weights = np.ones(NUM_ROLES, dtype=np.float32)
    for c in range(NUM_ROLES):
        if counts[c] > 0:
            w = (total / (NUM_ROLES * counts[c])) ** 0.42
            weights[c] = float(np.clip(w, 0.55, 5.5))
        else:
            weights[c] = 1.0
    return torch.from_numpy(weights).to(device)


def focal_cross_entropy(
    logits: torch.Tensor,
    targets: torch.Tensor,
    class_weights: torch.Tensor,
    gamma: float = 1.5,
    label_smoothing: float = 0.02,
) -> torch.Tensor:
    ce = F.cross_entropy(
        logits,
        targets,
        weight=class_weights,
        reduction="none",
        label_smoothing=label_smoothing,
    )
    pt = torch.exp(-F.cross_entropy(logits, targets, reduction="none"))
    loss = ((1.0 - pt) ** gamma) * ce
    return loss.mean()


def compute_ownership_metrics(
    subgraphs: List[Dict[str, Any]],
    own_scores_list: List[np.ndarray],
) -> Dict[str, float]:
    """Compute rigorous ownership metrics:
    - Overall Top-1 (all passives with >=2 candidate (ic, pin) pairs)
    - Shared-Power-Rail Decoupling Top-1 at exact (IC, Pin) level
    - Shared-Power-Rail Decoupling Top-1 at IC level (competing ICs >= 2 on same power rail)
    - Shared-Power-Rail Pin-within-IC Top-1 (among multiple power pins of the same IC)
    - Binary Ownership ROC-AUC across all valid pairs
    """
    all_y: List[float] = []
    all_s: List[float] = []

    overall_top1_ok = 0
    overall_top1_tot = 0

    shared_pin_ok = 0
    shared_pin_tot = 0

    shared_ic_ok = 0
    shared_ic_tot = 0

    shared_multi_ic_pin_ok = 0
    shared_multi_ic_pin_tot = 0

    for sg, scores in zip(subgraphs, own_scores_list):
        valid = sg["own_valid"]
        labels = sg["own_labels"]
        shared = sg["own_is_shared_pwr"]
        prefs = sg["cand_passive_refs"]
        ic_refs = sg["cand_ic_refs"]

        if valid.any():
            all_y.extend(labels[valid].tolist())
            all_s.extend(scores[valid].tolist())

        by_p: Dict[str, List[int]] = defaultdict(list)
        for k, pref in enumerate(prefs):
            if valid[k]:
                by_p[pref].append(k)

        for pref, ks in by_p.items():
            if len(ks) < 2:
                continue
            pos_ks = [k for k in ks if labels[k] > 0.5]
            if len(pos_ks) != 1:
                continue
            true_k = pos_ks[0]
            pred_k = max(ks, key=lambda k: float(scores[k]))

            overall_top1_tot += 1
            if pred_k == true_k:
                overall_top1_ok += 1

            if shared[true_k]:
                shared_pin_tot += 1
                if pred_k == true_k:
                    shared_pin_ok += 1

                distinct_ics = {ic_refs[k] for k in ks}
                if len(distinct_ics) >= 2:
                    shared_ic_tot += 1
                    if ic_refs[pred_k] == ic_refs[true_k]:
                        shared_ic_ok += 1
                    shared_multi_ic_pin_tot += 1
                    if pred_k == true_k:
                        shared_multi_ic_pin_ok += 1

    try:
        auc = float(roc_auc_score(all_y, all_s)) if len(set(all_y)) > 1 else 0.0
    except Exception:
        auc = 0.0

    return {
        "overall_top1": overall_top1_ok / max(1, overall_top1_tot),
        "overall_groups": overall_top1_tot,
        "shared_pwr_pin_top1": shared_pin_ok / max(1, shared_pin_tot),
        "shared_pwr_pin_groups": shared_pin_tot,
        "shared_pwr_ic_top1": shared_ic_ok / max(1, shared_ic_tot),
        "shared_pwr_ic_groups": shared_ic_tot,
        "shared_pwr_multi_ic_pin_top1": shared_multi_ic_pin_ok / max(1, shared_multi_ic_pin_tot),
        "pair_roc_auc": auc,
    }


@torch.no_grad()
def evaluate_gnn(
    model: SubcircuitGNN,
    subgraphs: List[Dict[str, Any]],
    device: torch.device,
) -> Dict[str, Any]:
    model.eval()
    y_true: List[int] = []
    y_pred: List[int] = []
    own_scores_list: List[np.ndarray] = []

    for sg in subgraphs:
        nf = torch.from_numpy(sg["node_feats"]).to(device)
        adj = torch.from_numpy(sg["adj"]).to(device)
        pi = torch.from_numpy(sg["pair_indices"]).to(device)
        pf = torch.from_numpy(sg["pair_feats"]).to(device)

        r_logits, o_logits, _ = model(nf, adj, pi, pf)
        preds = r_logits.argmax(dim=-1).cpu().numpy()
        mask = sg["node_mask"]
        y_true.extend(sg["role_labels"][mask].tolist())
        y_pred.extend(preds[mask].tolist())
        own_scores_list.append(o_logits.cpu().numpy())

    macro_f1 = float(f1_score(y_true, y_pred, labels=list(range(NUM_ROLES)), average="macro", zero_division=0))
    weighted_f1 = float(f1_score(y_true, y_pred, labels=list(range(NUM_ROLES)), average="weighted", zero_division=0))
    acc = float(np.mean(np.array(y_true) == np.array(y_pred))) if y_true else 0.0
    per_class_f1 = f1_score(y_true, y_pred, labels=list(range(NUM_ROLES)), average=None, zero_division=0)
    own_m = compute_ownership_metrics(subgraphs, own_scores_list)

    return {
        "macro_f1": macro_f1,
        "weighted_f1": weighted_f1,
        "accuracy": acc,
        "per_class_f1": {ROLE_CLASSES[i]: float(per_class_f1[i]) for i in range(NUM_ROLES)},
        "ownership": own_m,
        "y_true": y_true,
        "y_pred": y_pred,
    }


def evaluate_rule_baseline(subgraphs: List[Dict[str, Any]]) -> Dict[str, Any]:
    y_true: List[int] = []
    y_pred: List[int] = []
    own_scores_list: List[np.ndarray] = []

    for sg in subgraphs:
        r_preds, o_scores = predict_rules_on_subgraph(
            sg["node_feats"], sg["adj"], sg["pair_indices"], sg["pair_feats"]
        )
        mask = sg["node_mask"]
        y_true.extend(sg["role_labels"][mask].tolist())
        y_pred.extend(r_preds[mask].tolist())
        own_scores_list.append(o_scores)

    macro_f1 = float(f1_score(y_true, y_pred, labels=list(range(NUM_ROLES)), average="macro", zero_division=0))
    weighted_f1 = float(f1_score(y_true, y_pred, labels=list(range(NUM_ROLES)), average="weighted", zero_division=0))
    acc = float(np.mean(np.array(y_true) == np.array(y_pred))) if y_true else 0.0
    per_class_f1 = f1_score(y_true, y_pred, labels=list(range(NUM_ROLES)), average=None, zero_division=0)
    own_m = compute_ownership_metrics(subgraphs, own_scores_list)

    return {
        "macro_f1": macro_f1,
        "weighted_f1": weighted_f1,
        "accuracy": acc,
        "per_class_f1": {ROLE_CLASSES[i]: float(per_class_f1[i]) for i in range(NUM_ROLES)},
        "ownership": own_m,
        "y_true": y_true,
        "y_pred": y_pred,
    }


def export_and_verify_onnx(
    model: SubcircuitGNN,
    sample_sgs: List[Dict[str, Any]],
    onnx_path: Path,
) -> Dict[str, Any]:
    """Export to ONNX opset 17, verify operator set, PyTorch vs ORT precision (<1e-4), and CPU latency (<5ms)."""
    model_cpu = model.to("cpu").eval()
    sg0 = sample_sgs[0]
    dummy_nf = torch.from_numpy(sg0["node_feats"])
    dummy_adj = torch.from_numpy(sg0["adj"])
    dummy_pi = torch.from_numpy(sg0["pair_indices"])
    dummy_pf = torch.from_numpy(sg0["pair_feats"])

    onnx_path.parent.mkdir(parents=True, exist_ok=True)
    # Use legacy TorchScript exporter (dynamo=False) for clean static opset 17 standard operators
    export_kwargs = dict(
        input_names=["node_feats", "adj", "pair_indices", "pair_feats"],
        output_names=["role_logits", "ownership_logits", "graph_embedding"],
        dynamic_axes={
            "node_feats": {0: "num_nodes"},
            "adj": {1: "num_nodes", 2: "num_nodes"},
            "pair_indices": {0: "num_pairs"},
            "pair_feats": {0: "num_pairs"},
            "role_logits": {0: "num_nodes"},
            "ownership_logits": {0: "num_pairs"},
        },
        opset_version=17,
        do_constant_folding=True,
    )
    try:
        torch.onnx.export(
            model_cpu,
            (dummy_nf, dummy_adj, dummy_pi, dummy_pf),
            str(onnx_path),
            dynamo=False,
            **export_kwargs,
        )
    except TypeError:
        torch.onnx.export(
            model_cpu,
            (dummy_nf, dummy_adj, dummy_pi, dummy_pf),
            str(onnx_path),
            **export_kwargs,
        )

    # Check ONNX validity & audit every single operator for tract-onnx safety
    onnx_model = onnx.load(str(onnx_path))
    onnx.checker.check_model(onnx_model)
    op_types = sorted({node.op_type for node in onnx_model.graph.node})
    opset_ver = onnx_model.opset_import[0].version if onnx_model.opset_import else -1
    non_safe_ops = [op for op in op_types if op not in TRACT_SAFE_OPS]
    size_bytes = onnx_path.stat().st_size
    size_mb = size_bytes / (1024.0 * 1024.0)

    # Create single-threaded CPU ONNX Runtime session (matches realistic embedded/desktop Rust CPU inference)
    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 1
    sess_opts.inter_op_num_threads = 1
    sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    ort_sess = ort.InferenceSession(str(onnx_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])

    # Numerical parity verification across 30 diverse test subgraphs (varying N and M!)
    max_diff_role = 0.0
    max_diff_own = 0.0
    max_diff_emb = 0.0
    eval_subset = [sg for sg in sample_sgs if sg["pair_feats"].shape[0] > 0][:30]

    with torch.no_grad():
        for sg in eval_subset:
            pt_r, pt_o, pt_e = model_cpu(
                torch.from_numpy(sg["node_feats"]),
                torch.from_numpy(sg["adj"]),
                torch.from_numpy(sg["pair_indices"]),
                torch.from_numpy(sg["pair_feats"]),
            )
            ort_r, ort_o, ort_e = ort_sess.run(
                None,
                {
                    "node_feats": sg["node_feats"],
                    "adj": sg["adj"],
                    "pair_indices": sg["pair_indices"],
                    "pair_feats": sg["pair_feats"],
                },
            )
            max_diff_role = max(max_diff_role, float(np.max(np.abs(pt_r.numpy() - ort_r))))
            max_diff_own = max(max_diff_own, float(np.max(np.abs(pt_o.numpy() - ort_o))))
            max_diff_emb = max(max_diff_emb, float(np.max(np.abs(pt_e.numpy() - ort_e))))

    max_diff_all = max(max_diff_role, max_diff_own, max_diff_emb)

    # Single-subgraph CPU latency benchmark (warmup 20 + measure 200 runs across test graphs)
    for sg in eval_subset[:10]:
        ort_sess.run(
            None,
            {
                "node_feats": sg["node_feats"],
                "adj": sg["adj"],
                "pair_indices": sg["pair_indices"],
                "pair_feats": sg["pair_feats"],
            },
        )
    latencies_ms: List[float] = []
    for i in range(200):
        sg = eval_subset[i % len(eval_subset)]
        feed = {
            "node_feats": sg["node_feats"],
            "adj": sg["adj"],
            "pair_indices": sg["pair_indices"],
            "pair_feats": sg["pair_feats"],
        }
        t_start = time.perf_counter()
        ort_sess.run(None, feed)
        latencies_ms.append((time.perf_counter() - t_start) * 1000.0)

    latencies_ms.sort()
    p50_ms = latencies_ms[len(latencies_ms) // 2]
    p95_ms = latencies_ms[int(len(latencies_ms) * 0.95)]
    mean_ms = float(np.mean(latencies_ms))
    avg_nodes = float(np.mean([sg["node_feats"].shape[0] for sg in eval_subset]))
    avg_pairs = float(np.mean([sg["pair_feats"].shape[0] for sg in eval_subset]))

    return {
        "onnx_path": str(onnx_path),
        "opset": opset_ver,
        "size_bytes": size_bytes,
        "size_mb": round(size_mb, 3),
        "size_under_5mb": size_mb < 5.0,
        "op_types": op_types,
        "non_tract_safe_ops": non_safe_ops,
        "max_abs_diff_role": max_diff_role,
        "max_abs_diff_own": max_diff_own,
        "max_abs_diff_emb": max_diff_emb,
        "max_abs_diff_all": max_diff_all,
        "precision_under_1e4": max_diff_all < 1e-4,
        "cpu_mean_ms": round(mean_ms, 3),
        "cpu_p50_ms": round(p50_ms, 3),
        "cpu_p95_ms": round(p95_ms, 3),
        "latency_under_5ms": p50_ms < 5.0 and mean_ms < 5.0,
        "bench_avg_nodes": round(avg_nodes, 1),
        "bench_avg_pairs": round(avg_pairs, 1),
        "num_checked_subgraphs": len(eval_subset),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Train SubcircuitGNN and export ONNX opset 17.")
    parser.add_argument("--epochs", type=int, default=65)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--hidden-dim", type=int, default=112)
    parser.add_argument("--layers", type=int, default=4)
    parser.add_argument("--lr", type=float, default=1.8e-3)
    parser.add_argument("--weight-decay", type=float, default=2e-4)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    set_seed(args.seed)
    lab_root = Path(__file__).resolve().parent.parent
    proc_dir = lab_root / "data" / "processed"
    ckpt_dir = lab_root / "checkpoints"
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[env] PyTorch {torch.__version__} | Device: {device}", flush=True)
    if device.type == "cuda":
        print(f"[gpu] {torch.cuda.get_device_name(0)} | capability={torch.cuda.get_device_capability(0)}", flush=True)
    else:
        raise RuntimeError("CUDA not available! Verify PyTorch cu128 installation on RTX 5060 Ti.")

    with (proc_dir / "train_subgraphs.pkl").open("rb") as f:
        train_sgs = pickle.load(f)
    with (proc_dir / "val_subgraphs.pkl").open("rb") as f:
        val_sgs = pickle.load(f)
    with (proc_dir / "test_subgraphs.pkl").open("rb") as f:
        test_sgs = pickle.load(f)

    # Filter out any empty-pair edge cases cleanly
    train_sgs = [sg for sg in train_sgs if sg["pair_feats"].shape[0] > 0 and sg["node_mask"].any()]
    val_sgs = [sg for sg in val_sgs if sg["pair_feats"].shape[0] > 0 and sg["node_mask"].any()]
    test_sgs = [sg for sg in test_sgs if sg["pair_feats"].shape[0] > 0 and sg["node_mask"].any()]
    print(f"[data] train={len(train_sgs)} | val={len(val_sgs)} | test={len(test_sgs)} subgraphs", flush=True)

    # Evaluate Pure Rule Baseline first
    print("[baseline] Evaluating Pure Rule Baseline on val & test...", flush=True)
    rule_val = evaluate_rule_baseline(val_sgs)
    rule_test = evaluate_rule_baseline(test_sgs)
    print(
        f"[baseline/test] Macro-F1={rule_test['macro_f1']:.4f} | Acc={rule_test['accuracy']:.4f} "
        f"| Own Overall Top-1={rule_test['ownership']['overall_top1']:.4f} "
        f"| Shared-Pwr IC Top-1={rule_test['ownership']['shared_pwr_ic_top1']:.4f} "
        f"| Shared-Pwr Pin Top-1={rule_test['ownership']['shared_pwr_pin_top1']:.4f}",
        flush=True,
    )

    model = SubcircuitGNN(
        hidden_dim=args.hidden_dim,
        num_layers=args.layers,
        dropout=0.14,
    ).to(device)
    n_params = count_parameters(model)
    print(f"[model] SubcircuitGNN(H={args.hidden_dim}, L={args.layers}) | params={n_params:,} (~{n_params*4/1e6:.2f} MB FP32)", flush=True)

    class_weights = compute_class_weights(train_sgs, device)
    print(f"[weights] role class weights: {[round(x, 2) for x in class_weights.cpu().tolist()]}", flush=True)

    # Compute pos_weight for binary ownership BCE
    pos_cnt = sum(float(sg["own_labels"][sg["own_valid"]].sum()) for sg in train_sgs)
    tot_own = sum(int(sg["own_valid"].sum()) for sg in train_sgs)
    neg_cnt = max(1.0, tot_own - pos_cnt)
    pos_weight = torch.tensor([min(6.0, max(1.0, neg_cnt / max(pos_cnt, 1.0)))], device=device)

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=args.epochs, eta_min=args.lr * 0.03)

    best_score = -1.0
    best_epoch = 0
    best_ckpt = ckpt_dir / "best_subcircuit_gnn.pt"
    history: List[Dict[str, Any]] = []

    t_train_start = time.time()
    for epoch in range(1, args.epochs + 1):
        model.train()
        random.shuffle(train_sgs)
        ep_role_loss = 0.0
        ep_own_loss = 0.0
        ep_emb_loss = 0.0
        steps = 0

        for start in range(0, len(train_sgs), args.batch_size):
            batch_list = train_sgs[start : start + args.batch_size]
            batch = collate_block_diagonal(batch_list, device)

            optimizer.zero_grad(set_to_none=True)
            # Run encoder layers explicitly so we can supervise per-graph embeddings cleanly
            nf = batch["node_feats"]
            adj = batch["adj"]
            pi = batch["pair_indices"]
            pf = batch["pair_feats"]

            h = model.input_norm(model.input_proj(nf))
            h = h * torch.sigmoid(h)
            for layer in model.layers:
                h = layer(h, adj)

            # Role logits
            r_in = torch.cat([h, nf], dim=-1)
            r_h = model.role_norm(model.role_fc1(r_in))
            r_h = model.role_drop(r_h * torch.sigmoid(r_h))
            role_logits = model.role_fc2(r_h)

            # Ownership logits
            h_p = torch.index_select(h, 0, pi[:, 0])
            h_ic = torch.index_select(h, 0, pi[:, 1])
            h_net = torch.index_select(h, 0, pi[:, 2])
            own_in = torch.cat([h_p, h_ic, h_net, h_p * h_ic, h_p * h_net, pf], dim=-1)
            o_h = model.own_norm(model.own_fc1(own_in))
            o_h = model.own_drop(o_h * torch.sigmoid(o_h))
            o_h2 = model.own_fc2(o_h)
            o_h2 = o_h2 * torch.sigmoid(o_h2)
            own_logits = model.own_fc3(o_h2).squeeze(-1)

            # Loss 1: Role Focal CE
            mask = batch["node_mask"]
            loss_role = focal_cross_entropy(role_logits[mask], batch["role_labels"][mask], class_weights)

            # Loss 2: Vectorized Hierarchical Ownership Loss (IC smooth-max CE + exact Pin CE + BCE)
            ov = batch["own_valid"]
            if ov.any():
                loss_bce = F.binary_cross_entropy_with_logits(
                    own_logits[ov], batch["own_labels"][ov], pos_weight=pos_weight
                )
            else:
                loss_bce = torch.tensor(0.0, device=device)

            # 2a. Vectorized exact (IC, Pin) listwise CE
            if batch["pin_pack"] is not None:
                p_idx, p_mask, p_tgt, p_w = batch["pin_pack"]
                p_scores = own_logits[p_idx].masked_fill(~p_mask, -1e4)
                ce_pin = F.cross_entropy(p_scores, p_tgt, reduction="none")
                loss_pin_rank = (ce_pin * p_w).sum() / p_w.sum().clamp_min(1.0)
            else:
                loss_pin_rank = torch.tensor(0.0, device=device)

            # 2b. Vectorized IC-level smooth-max CE (eliminates multi-pin negative bias!)
            if batch["ic_pack"] is not None:
                ic_idx, ic_pmask, ic_cmask, ic_tgt, ic_w = batch["ic_pack"]
                # Smooth approximation to max_{pin in ic} own_logits: logsumexp(2*x)/2
                ic_pin_scores = own_logits[ic_idx].masked_fill(~ic_pmask, -1e4)
                ic_scores = torch.logsumexp(ic_pin_scores * 2.0, dim=-1) * 0.5
                ic_scores = ic_scores.masked_fill(~ic_cmask, -1e4)
                ce_ic = F.cross_entropy(ic_scores, ic_tgt, reduction="none")
                loss_ic_rank = (ce_ic * ic_w).sum() / ic_w.sum().clamp_min(1.0)
            else:
                loss_ic_rank = torch.tensor(0.0, device=device)

            loss_own = 0.25 * loss_bce + 0.55 * loss_pin_rank + 1.20 * loss_ic_rank

            # Loss 3: Subgraph Embedding Metric Alignment (graphs with similar role histograms get high cosine sim)
            g_embs = []
            g_hists = []
            for s_idx, e_idx, hist in batch["graph_slices"]:
                anc = h[s_idx]
                mean_g = h[s_idx:e_idx].mean(dim=0)
                g_raw = model.graph_fc1(torch.cat([anc, mean_g], dim=-1))
                g_norm = torch.sqrt((g_raw * g_raw).sum(dim=-1, keepdim=True) + 1e-8)
                g_embs.append(g_raw / g_norm)
                g_hists.append(hist)
            if len(g_embs) >= 4:
                E = torch.stack(g_embs, dim=0)
                H_t = torch.from_numpy(np.stack(g_hists, axis=0)).to(device)
                H_norm = F.normalize(H_t + 1e-6, dim=-1)
                sim_pred = torch.matmul(E, E.t())
                sim_tgt = torch.matmul(H_norm, H_norm.t())
                loss_emb = F.mse_loss(sim_pred, sim_tgt)
            else:
                loss_emb = torch.tensor(0.0, device=device)

            loss = loss_role + 0.85 * loss_own + 0.15 * loss_emb
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            optimizer.step()

            ep_role_loss += float(loss_role.item())
            ep_own_loss += float(loss_own.item())
            ep_emb_loss += float(loss_emb.item())
            steps += 1

        scheduler.step()

        if epoch == 1 or epoch % 5 == 0 or epoch == args.epochs:
            val_m = evaluate_gnn(model, val_sgs, device)
            # Composite model selection metric: Macro-F1 + shared-power ownership Top-1
            comb = (
                0.55 * val_m["macro_f1"]
                + 0.25 * val_m["ownership"]["shared_pwr_ic_top1"]
                + 0.20 * val_m["ownership"]["shared_pwr_pin_top1"]
            )
            history.append(
                {
                    "epoch": epoch,
                    "role_loss": round(ep_role_loss / max(1, steps), 4),
                    "own_loss": round(ep_own_loss / max(1, steps), 4),
                    "val_macro_f1": round(val_m["macro_f1"], 4),
                    "val_acc": round(val_m["accuracy"], 4),
                    "val_own_overall_top1": round(val_m["ownership"]["overall_top1"], 4),
                    "val_shared_ic_top1": round(val_m["ownership"]["shared_pwr_ic_top1"], 4),
                    "val_shared_pin_top1": round(val_m["ownership"]["shared_pwr_pin_top1"], 4),
                    "composite": round(comb, 4),
                }
            )
            marker = ""
            if comb > best_score:
                best_score = comb
                best_epoch = epoch
                torch.save(
                    {
                        "state_dict": model.state_dict(),
                        "hidden_dim": args.hidden_dim,
                        "num_layers": args.layers,
                        "epoch": epoch,
                        "val_composite": comb,
                    },
                    best_ckpt,
                )
                marker = " *BEST*"
            print(
                f"[ep {epoch:02d}/{args.epochs}] loss(r={ep_role_loss/max(1,steps):.3f}, o={ep_own_loss/max(1,steps):.3f}) "
                f"| val Macro-F1={val_m['macro_f1']:.4f} Acc={val_m['accuracy']:.4f} "
                f"| Own Top1(all={val_m['ownership']['overall_top1']:.3f}, "
                f"sh_ic={val_m['ownership']['shared_pwr_ic_top1']:.3f}, "
                f"sh_pin={val_m['ownership']['shared_pwr_pin_top1']:.3f}){marker}",
                flush=True,
            )

    train_elapsed = time.time() - t_train_start
    print(f"\n[train] Finished in {train_elapsed:.1f}s | Best epoch={best_epoch} (val composite={best_score:.4f})", flush=True)

    # Load best checkpoint and evaluate on unseen TEST split
    ckpt = torch.load(best_ckpt, map_location=device, weights_only=True)
    model.load_state_dict(ckpt["state_dict"])
    gnn_val = evaluate_gnn(model, val_sgs, device)
    gnn_test = evaluate_gnn(model, test_sgs, device)

    print("\n=== Unseen TEST Set Comparison (Rule Baseline vs Lightweight GNN) ===", flush=True)
    print(
        f"Role Macro-F1            : Rule={rule_test['macro_f1']:.4f} -> GNN={gnn_test['macro_f1']:.4f} "
        f"(+{gnn_test['macro_f1']-rule_test['macro_f1']:.4f})",
        flush=True,
    )
    print(
        f"Role Accuracy            : Rule={rule_test['accuracy']:.4f} -> GNN={gnn_test['accuracy']:.4f} "
        f"(+{gnn_test['accuracy']-rule_test['accuracy']:.4f})",
        flush=True,
    )
    print(
        f"Ownership Overall Top-1  : Rule={rule_test['ownership']['overall_top1']:.4f} -> GNN={gnn_test['ownership']['overall_top1']:.4f}",
        flush=True,
    )
    print(
        f"Shared-Pwr IC Top-1      : Rule={rule_test['ownership']['shared_pwr_ic_top1']:.4f} -> GNN={gnn_test['ownership']['shared_pwr_ic_top1']:.4f}",
        flush=True,
    )
    print(
        f"Shared-Pwr (IC,Pin) Top-1: Rule={rule_test['ownership']['shared_pwr_pin_top1']:.4f} -> GNN={gnn_test['ownership']['shared_pwr_pin_top1']:.4f}",
        flush=True,
    )
    print(
        f"Ownership Pair ROC-AUC   : Rule={rule_test['ownership']['pair_roc_auc']:.4f} -> GNN={gnn_test['ownership']['pair_roc_auc']:.4f}",
        flush=True,
    )

    # Export ONNX opset 17 & run precision + CPU latency verification
    onnx_path = lab_root / "artifacts" / "subcircuit_gnn.onnx"
    onnx_meta = export_and_verify_onnx(model, test_sgs, onnx_path)
    print("\n=== ONNX Opset 17 Export & Verification ===", flush=True)
    print(json.dumps(onnx_meta, indent=2), flush=True)

    # Persist complete structured evaluation metrics for eval_report.md
    cm = confusion_matrix(gnn_test["y_true"], gnn_test["y_pred"], labels=list(range(NUM_ROLES))).tolist()
    eval_payload = {
        "train_elapsed_sec": round(train_elapsed, 1),
        "best_epoch": best_epoch,
        "num_parameters": n_params,
        "hidden_dim": args.hidden_dim,
        "num_layers": args.layers,
        "device": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu",
        "history": history,
        "rule_val": {k: v for k, v in rule_val.items() if k not in ("y_true", "y_pred")},
        "rule_test": {k: v for k, v in rule_test.items() if k not in ("y_true", "y_pred")},
        "gnn_val": {k: v for k, v in gnn_val.items() if k not in ("y_true", "y_pred")},
        "gnn_test": {k: v for k, v in gnn_test.items() if k not in ("y_true", "y_pred")},
        "gnn_test_confusion_matrix": cm,
        "onnx_verification": onnx_meta,
    }
    (lab_root / "artifacts" / "train_eval_metrics.json").write_text(
        json.dumps(eval_payload, indent=2), encoding="utf-8"
    )


if __name__ == "__main__":
    main()
