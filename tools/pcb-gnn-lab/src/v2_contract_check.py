"""Automated v2 Quality, Leakage, ONNX & Pure-Rust Contract Validator.

Run after P1/P2/P3/P4:
  .venv\\Scripts\\python.exe -m src.v2_contract_check --stage all
  .venv\\Scripts\\python.exe -m src.v2_contract_check --stage data
  .venv\\Scripts\\python.exe -m src.v2_contract_check --stage onnx
  .venv\\Scripts\\python.exe -m src.v2_contract_check --stage templates

Exits 0 ONLY if every hard contract requirement for pure-Rust `packages/eda-core/src/gnn.rs`
and zero-leakage benchmarking passes.
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Set

import numpy as np

LAB_ROOT = Path(__file__).resolve().parent.parent

PURE_RUST_SAFE_OPS: Set[str] = {
    "MatMul", "Gemm", "Add", "Sub", "Mul", "Div", "Sqrt", "Pow",
    "Sigmoid", "Relu", "Tanh", "Softmax",
    "ReduceMean", "ReduceSum", "Concat", "Gather", "Slice",
    "Squeeze", "Unsqueeze", "Reshape", "Transpose", "Shape",
    "Constant", "Cast", "Clip", "Where", "Identity",
}

FORBIDDEN_EXTS: Set[str] = {".step", ".stp", ".wrl", ".gbr", ".drl", ".zip", ".pdf", ".png"}


def _fail(errors: List[str], msg: str) -> None:
    errors.append(msg)
    print(f"[FAIL] {msg}")


def _ok(msg: str) -> None:
    print(f"[OK]   {msg}")


def _normalize_split_map(raw_map: Dict[str, Any]) -> Dict[str, str]:
    """Support both {'train': [id1, ...], 'val': [...], 'test': [...]} and {id1: 'train', ...}."""
    if not raw_map:
        return {}
    first_val = next(iter(raw_map.values()))
    if isinstance(first_val, list):
        out: Dict[str, str] = {}
        for split_name, items in raw_map.items():
            for item in items:
                out[str(item)] = str(split_name)
        return out
    return {str(k): str(v) for k, v in raw_map.items()}


def check_data(errors: List[str]) -> None:
    manifest_v2_path = LAB_ROOT / "data" / "manifest_v2.json"
    splits_v2_path = LAB_ROOT / "data" / "splits_v2.json"
    splits_v1_path = LAB_ROOT / "data" / "splits.json"

    if not manifest_v2_path.exists():
        _fail(errors, f"Missing {manifest_v2_path}")
        return
    if not splits_v2_path.exists():
        _fail(errors, f"Missing {splits_v2_path}")
        return

    manifest_v2 = json.loads(manifest_v2_path.read_text(encoding="utf-8"))
    boards: List[Dict[str, Any]] = (
        manifest_v2["boards"] if isinstance(manifest_v2, dict) and "boards" in manifest_v2 else manifest_v2
    )
    n_boards = len(boards)
    if n_boards < 4500:
        _fail(errors, f"Board count {n_boards} < hard floor 4500 (target 5000)")
    else:
        _ok(f"Board count = {n_boards}")

    n_sch = sum(1 for b in boards if b.get("sch_matched") or b.get("sch_local_files"))
    if n_sch < 1200:
        _fail(errors, f"Schematic-matched boards {n_sch} < hard floor 1200")
    else:
        _ok(f"Schematic-matched boards = {n_sch}")

    # Check zero forbidden 3D/media bloat under data/raw*
    bad_files = []
    for raw_dir in [LAB_ROOT / "data" / "raw", LAB_ROOT / "data" / "raw_v2"]:
        if not raw_dir.exists():
            continue
        for p in raw_dir.rglob("*"):
            if p.is_file() and p.suffix.lower() in FORBIDDEN_EXTS:
                bad_files.append(str(p))
                if len(bad_files) >= 5:
                    break
    if bad_files:
        _fail(errors, f"Forbidden bloat files found under data/raw*: {bad_files}")
    else:
        _ok("Zero .step/.wrl/.gbr/.pdf/.zip bloat files in data/raw*")

    # Zero leakage assertions
    splits_v2 = json.loads(splits_v2_path.read_text(encoding="utf-8"))
    board_splits = _normalize_split_map(splits_v2.get("board_splits", {}))
    repo_splits = _normalize_split_map(splits_v2.get("repo_splits", {}))

    train_val_repos = {r.lower() for r, sp in repo_splits.items() if sp in ("train", "val")}
    test_repos = {r.lower() for r, sp in repo_splits.items() if sp == "test"}
    overlap = train_val_repos & test_repos
    if overlap:
        _fail(errors, f"Repo overlap between train/val and test: {len(overlap)} repos")
    else:
        _ok(f"Zero repo overlap between train/val ({len(train_val_repos)}) and test ({len(test_repos)})")

    if splits_v1_path.exists():
        splits_v1 = json.loads(splits_v1_path.read_text(encoding="utf-8"))
        v1_board_splits = _normalize_split_map(splits_v1.get("board_splits", {}))
        v1_repo_splits = _normalize_split_map(splits_v1.get("repo_splits", {}))
        v1_test_boards = {bid for bid, sp in v1_board_splits.items() if sp == "test"}
        v1_test_repos = {r.lower() for r, sp in v1_repo_splits.items() if sp == "test"}

        leaked_v1_repos = v1_test_repos & train_val_repos
        if leaked_v1_repos:
            _fail(errors, f"v1_test_68 repo leakage into v2 train/val: {sorted(leaked_v1_repos)[:5]}")
        else:
            _ok(f"Zero v1_test_68 repo leakage ({len(v1_test_repos)} locked repos)")

        missing_v1_test = [bid for bid in v1_test_boards if board_splits.get(bid) != "test"]
        if missing_v1_test:
            _fail(errors, f"v1_test_68 boards missing from v2 test split: {len(missing_v1_test)}")
        else:
            _ok(f"All {len(v1_test_boards)} v1_test_68 boards preserved in v2 test split")

    if "lukevassallo/rl_pcb" in train_val_repos:
        _fail(errors, "RL_PCB external validation repo leaked into v2 train/val!")
    else:
        _ok("Zero RL_PCB external validation repo leakage")

    # Structural fingerprint leakage check if recorded
    train_val_fps: Set[str] = set()
    test_fps: Set[str] = set()
    for b in boards:
        fp = b.get("struct_fingerprint") or b.get("structural_fingerprint")
        if not fp:
            continue
        sp = board_splits.get(b.get("board_id", ""))
        if sp in ("train", "val"):
            train_val_fps.add(fp)
        elif sp == "test":
            test_fps.add(fp)
    fp_overlap = train_val_fps & test_fps
    if fp_overlap:
        _fail(errors, f"Structural fingerprint leakage between train/val and test: {len(fp_overlap)}")
    elif train_val_fps or test_fps:
        _ok(f"Zero structural fingerprint leakage ({len(train_val_fps)} train/val vs {len(test_fps)} test)")


def check_onnx(errors: List[str]) -> None:
    import onnx
    import onnxruntime as ort

    onnx_path = LAB_ROOT / "artifacts" / "v2" / "subcircuit_gps_v2.onnx"
    if not onnx_path.exists():
        _fail(errors, f"Missing {onnx_path}")
        return

    size_mb = onnx_path.stat().st_size / (1024 * 1024)
    if size_mb > 10.0:
        _fail(errors, f"ONNX size {size_mb:.2f} MB > 10.0 MB limit")
    else:
        _ok(f"ONNX size = {size_mb:.2f} MB (<= 10.0 MB)")

    model = onnx.load(str(onnx_path))
    onnx.checker.check_model(model)

    opset = max((imp.version for imp in model.opset_import if imp.domain in ("", "ai.onnx")), default=0)
    if opset != 17:
        _fail(errors, f"ONNX opset {opset} != 17")
    else:
        _ok("ONNX opset = 17")

    ops = {n.op_type for n in model.graph.node}
    bad_ops = sorted(ops - PURE_RUST_SAFE_OPS)
    if bad_ops:
        _fail(errors, f"Unsupported ops for pure-Rust engine: {bad_ops}")
    else:
        _ok(f"All {len(ops)} ONNX op types are pure-Rust safe: {sorted(ops)}")

    in_names = [i.name for i in model.graph.input]
    out_names = [o.name for o in model.graph.output]
    expected_in = ["node_feats", "adj", "pair_indices", "pair_feats"]
    expected_out = ["role_logits", "ownership_logits", "graph_embedding", "placement_prior"]
    if in_names != expected_in:
        _fail(errors, f"ONNX inputs {in_names} != expected {expected_in}")
    else:
        _ok(f"ONNX inputs match contract: {in_names}")
    if out_names != expected_out:
        _fail(errors, f"ONNX outputs {out_names} != expected {expected_out}")
    else:
        _ok(f"ONNX outputs match contract: {out_names}")

    # Verify required pure-Rust weight initializers exist
    init_names = {t.name for t in model.graph.initializer}
    required_prefixes = [
        "input_proj.", "input_norm.",
        "layers.0.msg_proj.", "layers.0.gate_proj.", "layers.0.norm_local.",
        "layers.0.q_proj.", "layers.0.k_proj.", "layers.0.v_proj.",
        "layers.0.edge_bias", "layers.0.attn_out_proj.", "layers.0.norm_attn.",
        "layers.0.ffn1.", "layers.0.ffn2.", "layers.0.norm_ffn.",
        "role_fc1.", "role_norm.", "role_fc2.",
        "own_fc1.", "own_norm.", "own_fc2.", "own_fc3.",
        "graph_fc1.",
        "prior_fc1.", "prior_norm.", "prior_fc2.",
    ]
    missing_init = [p for p in required_prefixes if not any(n.startswith(p) for n in init_names)]
    if missing_init:
        _fail(errors, f"Missing expected weight initializers for pure-Rust loader: {missing_init}")
    else:
        _ok(f"All required SubcircuitGPSv2 weight initializers present ({len(init_names)} total)")

    # Smoke test single-thread ORT inference & latency on synthetic 57-node subgraph (AK5552 scale)
    so = ort.SessionOptions()
    so.intra_op_num_threads = 1
    so.inter_op_num_threads = 1
    sess = ort.InferenceSession(str(onnx_path), sess_options=so, providers=["CPUExecutionProvider"])

    rng = np.random.default_rng(42)
    N, M = 57, 48
    feed = {
        "node_feats": rng.standard_normal((N, 32), dtype=np.float32),
        "adj": np.clip(rng.standard_normal((4, N, N), dtype=np.float32), 0.0, 1.0),
        "pair_indices": rng.integers(0, N, size=(M, 3), dtype=np.int64),
        "pair_feats": rng.standard_normal((M, 20), dtype=np.float32),
    }
    outs = sess.run(None, feed)
    expected_shapes = [(N, 10), (M,), (64,), (N, 6)]
    for name, arr, exp_shape in zip(expected_out, outs, expected_shapes):
        if tuple(arr.shape) != exp_shape:
            _fail(errors, f"Output {name} shape {arr.shape} != expected {exp_shape}")
        elif not np.all(np.isfinite(arr)):
            _fail(errors, f"Output {name} contains NaN/Inf!")
    emb_norm = float(np.linalg.norm(outs[2]))
    if abs(emb_norm - 1.0) > 1e-3:
        _fail(errors, f"graph_embedding is not L2-normalized (norm={emb_norm:.5f})")
    else:
        _ok(f"All 4 outputs finite, exact shapes verified, graph_embedding L2 norm={emb_norm:.5f}")

    # Benchmark 50 single-thread runs
    for _ in range(5):
        sess.run(None, feed)
    times_ms = []
    for _ in range(50):
        t0 = time.perf_counter()
        sess.run(None, feed)
        times_ms.append((time.perf_counter() - t0) * 1000.0)
    p50 = float(np.median(times_ms))
    if p50 > 4.0:
        _fail(errors, f"Single-thread ORT CPU P50 latency {p50:.2f} ms > 4.0 ms")
    else:
        _ok(f"Single-thread ORT CPU P50 latency (N=57, M=48) = {p50:.2f} ms (<= 4.0 ms)")


def check_templates(errors: List[str]) -> None:
    jsonl_path = LAB_ROOT / "artifacts" / "v2" / "templates_v2.jsonl"
    bin_path = LAB_ROOT / "artifacts" / "v2" / "template_index_v2.bin"

    for p in (jsonl_path, bin_path):
        if not p.exists():
            _fail(errors, f"Missing {p}")
            return

    lines = [l.strip() for l in jsonl_path.read_text(encoding="utf-8").splitlines() if l.strip()]
    n_lines = len(lines)
    if n_lines < 1200:
        _fail(errors, f"Template count {n_lines} < 1200 (target 1500-2000)")
    else:
        _ok(f"Template count = {n_lines}")

    comb_mb = (jsonl_path.stat().st_size + bin_path.stat().st_size) / (1024 * 1024)
    if comb_mb > 4.5:
        _fail(errors, f"Combined templates_v2.jsonl + template_index_v2.bin size {comb_mb:.2f} MB > 4.5 MB")
    else:
        _ok(f"Combined template assets size = {comb_mb:.2f} MB (<= 4.5 MB)")

    raw = bin_path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"PGIX":
        _fail(errors, "Invalid PGIX binary header in template_index_v2.bin")
        return
    ver, count, emb_dim, role_dim = struct.unpack("<IIII", raw[4:20])
    if ver != 1 or emb_dim != 64 or role_dim != 10:
        _fail(errors, f"PGIX header mismatch: ver={ver}, emb_dim={emb_dim}, role_dim={role_dim}")
        return
    if count != n_lines:
        _fail(errors, f"PGIX count ({count}) != templates_v2.jsonl lines ({n_lines})")
        return
    expected_bytes = 20 + count * (emb_dim + role_dim) * 4
    if len(raw) != expected_bytes:
        _fail(errors, f"PGIX byte length {len(raw)} != expected {expected_bytes}")
        return
    _ok(f"PGIX v1 binary exact match: count={count}, emb_dim={emb_dim}, role_dim={role_dim}, bytes={len(raw)}")

    # Verify zero test-split boards leaked into templates
    splits_v2_path = LAB_ROOT / "data" / "splits_v2.json"
    if splits_v2_path.exists():
        splits_v2 = json.loads(splits_v2_path.read_text(encoding="utf-8"))
        board_splits = _normalize_split_map(splits_v2.get("board_splits", {}))
        leaked = 0
        fams: Set[str] = set()
        for ln in lines:
            obj = json.loads(ln)
            if obj.get("family"):
                fams.add(obj["family"])
            bid = obj.get("board_id", "")
            if board_splits.get(bid) == "test":
                leaked += 1
        if leaked > 0:
            _fail(errors, f"{leaked} templates originated from test split!")
        else:
            _ok(f"Zero test-split leakage in templates across {len(fams)} families: {sorted(fams)}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", choices=["data", "onnx", "templates", "all"], default="all")
    args = ap.parse_args()

    errors: List[str] = []
    if args.stage in ("data", "all"):
        check_data(errors)
    if args.stage in ("onnx", "all"):
        check_onnx(errors)
    if args.stage in ("templates", "all"):
        check_templates(errors)

    if errors:
        print(f"\nCONTRACT CHECK FAILED ({len(errors)} error(s)).")
        return 1
    print("\nALL V2 CONTRACT CHECKS PASSED.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
