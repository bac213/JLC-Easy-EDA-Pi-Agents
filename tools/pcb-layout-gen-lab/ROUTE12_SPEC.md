# Route 1 + Route 2 Master Quality Specification
# Local Subcircuit Conditional Flow-Matching Placer (`SubcircuitFlowPlacer`) + Neural Layout Critic (`PCBLayoutCritic`) + 100-Board Rust `eda-core` Benchmark

> **Scope**: Strictly isolated inside `e:\rwkk\tools\pcb-layout-gen-lab\`.
> **Read-Only Shared Resources**:
> - Python env: `e:\rwkk\tools\pcb-gnn-lab\.venv\Scripts\python.exe` (PyTorch cu128, RTX 5060 Ti 16 GB)
> - 5,000-board dataset (READ-ONLY — NEVER write or delete anything inside `tools/pcb-gnn-lab/`!):
>   `e:\rwkk\tools\pcb-gnn-lab\data\manifest_v2.json`, `splits_v2.json`, `raw/`, `raw_v2/`, `raw_v2_sch/`
> - Production Rust binary (READ-ONLY): `e:\rwkk\packages\eda-core\target\release\eda-core-cli.exe`
> **Hard Boundaries**:
> - **NEVER modify `packages/`, `scripts/`, `release/`, or ANY file inside `tools/pcb-gnn-lab/`** (Sister Kitty #1 is actively running `v2.1` inside `tools/pcb-gnn-lab/`!).
> - **NEVER run `git commit` or `git push`** (Main coordinator audits and integrates after completion).
> - **STRICT GPU COURTESY RULE (ZERO OOM)**: Sister Kitty #1 (`69ba34e3-36a0-4d3f-8034-14561bcd31d1`) is currently running `v2.1` on the shared RTX 5060 Ti 16 GB.
>   - Do ALL CPU work FIRST (Stage A: 100-board Rust `eda-core` benchmark harness + Stage B: 24,000-subcircuit 2D coordinate dataset + Stage C: `PCBLayoutCritic` synthetic hard-negative degradation generator).
>   - **BEFORE launching ANY CUDA training**, check BOTH:
>     1. `nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits` is `< 3000` MiB, AND
>     2. No active `python` process running `train_and_export_v2` / `v2_1` exists!
>   - If Sister Kitty #1 is currently training on CUDA, sleep/wait cleanly until she finishes & releases VRAM, then load her latest `v2.1` (or `v2`) frozen ONNX/embeddings and take full ownership of the RTX 5060 Ti 16 GB!

---

## 0. Heartbeat & Engineering Discipline

- Update `e:\rwkk\tools\pcb-layout-gen-lab\artifacts\status.json` after every milestone (`stage`, `bench_100_done`, `dataset_subgraphs`, `critic_val_auc`, `flow_val_metrics`, `best_of_k_win_rate`, `updated_at`).
- **Zero-Leakage Law**: Strictly inherit the exact repo/fingerprint `train / val / test` split from `e:\rwkk\tools\pcb-gnn-lab\data\splits_v2.json`!
  - `train` (~3,800 boards): model training ONLY.
  - `val` (~600 boards): early stopping, hyperparameter selection, calibration.
  - `test` (~600 unseen boards, superset of `v1_test_68`) + `RL_PCB` 9 external boards + `CODER (AK5552)`: **STRICTLY HELD-OUT evaluation & 100-board Rust benchmark ONLY!**

---

## Stage A (CPU-Only). 100-Board Real-World Rust `eda-core` End-to-End Benchmark Harness

Build `src/bench_rust_100.py` to evaluate real PCB placement & 3D copper routing quality across **100 diverse unseen IC subcircuits** drawn strictly from `v2_test` (stratified across all 7 families: Audio Codec, MCU+XTAL, DC-DC Buck/Boost, USB/ESD, OpAmp/ADC, RF Matching, Sensor/IMU; `4 <= movable_passives <= 24`, QFN/LQFP/SOIC/TSSOP/SOT).

1. Convert each KiCad subcircuit into an exact `eda-core-cli.exe --serve` fixture (`RELAXED` + `ROUTE3D` wire protocol — same exact coordinate/clearance rules as production EasyEDA!).
2. For each of the 100 unseen subcircuits, measure **3 baselines** through the REAL Rust binary (`eda-core-cli.exe`):
   - **Human Engineer Ground Truth** (actual routed KiCad placement fed into Rust `ROUTE3D` for copper reference)
   - **Current Rust Heuristic (`RELAXED`)** → fed into Rust `ROUTE3D`
   - **Neural Flow-Matching + Critic Best-of-K (`SubcircuitFlowPlacer + Rust Legalizer + PCBLayoutCritic + ROUTE3D`)** (evaluated in Stage D!)
3. Track hard physical metrics on all 100 subcircuits:
   - `zero_collision_rate` (must be **100.0%** after legalization!)
   - `copper_resolved_ratio` (`resolved_connections / total_connections` from real Rust 3D voxel A* router)
   - `mean_vias_per_subcircuit`
   - `mean_wirelength_mm`
   - `mean_crossings`
   - `hf_before_bulk_chain_rate` (fraction of RC/LC filter chains preserving `IC -> HF -> Bulk -> R/FB` inline order)
   - `mean_pad_dist_error_vs_human_mm` & `mean_critic_score`
4. Save deterministic 100-subcircuit benchmark fixture cache to `data/bench_100_fixtures.pkl` and baseline report to `reports/bench_100_baseline.md`.

---

## Stage B (CPU-Only). Local Subcircuit 2D Geometry Dataset (`~20,000–30,000` Subcircuits)

Build `src/build_layout_dataset.py` extracting canonical IC-centric local placement problems from `train / val / test` boards (strictly respecting `splits_v2.json`!):

1. **Canonical IC-Intrinsic Coordinate Frame (Rotation- & Translation-Invariant!)**:
   - Anchor IC sits fixed at `(0, 0)` in its unrotated intrinsic footprint frame (all passive centers `(x_i, y_i)`, passive pad offsets, and IC pin coords `(px_k, py_k)` rotated by `-ic.rot_deg` around `(ic.x, ic.y)`!).
   - Filter to clean local subcircuits: `3 <= movable_passives <= 32`, all movable passives within `15.0 mm` of their target IC pin, zero absurd overlaps in GT (`overlap < 0.05 mm`).
2. **Per-Passive Target State `y_i ∈ R^6` (Continuous + Periodic Orientation)**:
   - `dx_norm = (x_i - target_pin_x) / 10.0` (clamped `[-2.0, 2.0]`, relative to its **owner IC pin**, so flow-matching starts right around the target pin!)
   - `dy_norm = (y_i - target_pin_y) / 10.0`
   - `cos_rot = cos(rel_rot_rad)`, `sin_rot = sin(rel_rot_rad)` (exact 2D rotation without 0°/360° discontinuity; at inference snapped to `{0°, 90°, 180°, 270°}` via `atan2`!)
   - `same_layer = +1.0` if same copper layer as anchor IC else `-1.0`
   - Auxiliary target: `pin_outward_dot` (to supervise clean pad-facing-IC polarity on 2-pin passives!)
3. **Rich Condition Features (Zero Placement-Coordinate Leakage!)**:
   - Component node features (`32`-dim universal features + body `(w_mm, h_mm)` + target IC pin local `(px_norm, py_norm, outward_nx, outward_ny)` + optional frozen `SubcircuitGPS v2/v2.1` role probabilities `[10]` & placement priors `[6]`!)
   - Multi-relational graph adjacency (`comp-sig`, `comp-pwr`, `comp-gnd`, `adj-pin-sig-coupling`, `symmetric-passive-pair` + IC pin geometry pairwise distances `(dx_pin, dy_pin)`!).
   - **Data Augmentation**: Exact 4-fold 90° rotational symmetry (`0° / 90° / 180° / 270°`) + horizontal/vertical mirror flips applied consistently to BOTH IC pin coords and passive target `(dx, dy, rot)` during training (**8× exact geometric data augmentation!!**).

---

## Stage C (CPU-Only + GPU Training). Route 2: `PCBLayoutCritic` ("Old Hardware Engineer" Pairwise Preference & Degradation Scorer)

Build `src/critic_dataset.py`, `src/model_critic.py`, `src/train_critic.py`:

### 1. High-Fidelity Synthetic Degradation Generator (8 Real Hardware Failure Modes!)
For every real human-routed subcircuit (`y_pos`), generate **hard negative degraded layouts (`y_neg`)** that STILL look plausible or even "routable", specifically targeting real PCB layout failures:
1. **`rc_t_stub`**: Swap RC feed resistor (`R/FB`) inward ahead of its filter capacitor (`C`), creating a T-stub bypass!
2. **`decoupling_order_inverted`**: Swap a `100nF` HF cap and a `10uF/22uF` bulk cap so bulk steals the inner slot!
3. **`decoupling_pushed_far`**: Push an HF decoupling / crystal / bridge cap `3–8 mm` outward along its pin normal!
4. **`diff_symmetry_broken`**: Shift or rotate one leg of a differential pair (`R21/R22`) asymmetrically by `1.5–4 mm` or `90°`!
5. **`pad_polarity_flipped`**: Rotate a 2-pin passive `180°` so its signal pad faces AWAY from its IC pin (forcing ugly U-turn backtrack)!
6. **`self_gnd_blocking`**: Rotate an inline filter cap `90°` so its own GND pad sits directly between the IC pin and the next cap/resistor!
7. **`clock_exit_blocked`**: Slide a low-priority passive directly into the outward escape corridor of an unrelated signal/clock pin!
8. **`crowded_overlap_or_messy_alignment`**: Add realistic jitter (`±0.8 mm`) + slight rotation mismatch breaking neat collinear rows (`mixedAxes`)!

### 2. `PCBLayoutCritic` Architecture (Pure-Rust ONNX Opset 17 Compatible, `< 5 MB`, `< 2 ms` CPU!)
- Input: Subgraph condition features + candidate placement pose `(x_i, y_i, w_i, h_i, cos_rot, sin_rot, same_layer)` + pairwise physical distance & overlap/corridor-block geometry features computed directly from candidate poses!
- Architecture: 4-Layer Edge-Biased GraphGPS (`H=128, heads=4`, pure standard opset 17 ops: `ManualLayerNorm`, `x*sigmoid(x)`, explicit `MatMul` attention, NO custom ops!).
- Outputs:
  - `layout_score`: `float32[1]` (global scalar aesthetics + SI/PI quality score trained with Bradley-Terry pairwise margin ranking loss `log(1 + exp(-(s_pos - s_neg)))` + severity-weighted margin!)
  - `node_defect_logits`: `float32[N, 8]` (per-component multi-label defect detector for Stage 5 `pcb_review`! Pinpoints WHICH exact part has `rc_t_stub / decoupling_inverted / pushed_far / diff_asymmetric / polarity_flipped / self_gnd_block / exit_blocked / misaligned`!)
- **Hard Quality Gates for `PCBLayoutCritic`**:
  - Pairwise preference accuracy (`human > degraded`) on unseen `v2_test`: **`>= 93.0%`** (and `>= 90%` even on single-part subtle degradations like `pad_polarity_flipped` & `decoupling_order_inverted`!).
  - Per-node defect detection Macro ROC-AUC on unseen `v2_test`: **`>= 0.92`**!
  - Export `artifacts/pcb_layout_critic.onnx` (`< 5 MB`, opset 17, PyTorch vs ORT diff `< 1e-4`, CPU P50 `< 2.5 ms`).

---

## Stage D (GPU Training — AFTER `v2.1` Releases GPU!). Route 1: `SubcircuitFlowPlacer` (Conditional Optimal-Transport Flow Matching + Best-of-K Rust Physics Loop)

Build `src/model_flow.py`, `src/train_flow.py`, `src/eval_flow_and_critic.py`:

### 1. Conditional Flow-Matching (OT-CFM) Vector Field Model
Why Optimal-Transport Conditional Flow Matching (Lipman et al. ICLR 2023) over vanilla DDPM?
- Straight linear trajectories `y_t = (1 - t) * z_0 + t * y_1` (`z_0 ~ N(0, I)` centered around each passive's target IC pin!) → target velocity `v* = y_1 - z_0`.
- Converges cleanly in just **12–16 Euler/Heun ODE steps** (vs 100–1,000 DDPM steps!), running **Best-of-8 generation in `< 40 ms` on CPU**!
- **Equivariant-Aware GraphGPS Velocity Network (`H=160, L=6, heads=4`, `< 8 MB` ONNX)**:
  - Inputs per ODE step: `cond_feats [N, D_cond]`, `y_t [N, 5]` (`dx, dy, cos, sin, layer`), `t_embed [1]` (sinusoidal time embedding), `adj [R, N, N]`, plus dynamic **current-state pairwise distance & overlap features** `(dx_ij, dy_ij, dist_ij, overlap_ij)` computed at state `y_t` so components actively push apart and align into crisp rows during denoising!
  - Pure standard ONNX opset 17 ops (`ManualLayerNorm`, `x*sigmoid(x)`, explicit `MatMul` attention, NO custom ops!).
  - **Loss**: Weighted velocity MSE (`dx/dy` + periodic `cos/sin` + `layer`) + **differentiable soft overlap repulsion penalty** on predicted clean state `y_hat_1 = y_t + (1 - t) * v_pred` + **anchor keepout repulsion penalty**!

### 2. Physics-Verified Best-of-K Pipeline (Neural Generation → Rust Legalization → Critic + 3D Router!)
At evaluation & inference time on each unseen subcircuit:
1. Sample `K = 8` diverse candidate placements from `SubcircuitFlowPlacer` (16 Heun ODE steps, snapping rotation to legal `{0°, 90°, 180°, 270°}` and checking pad-facing-IC polarity).
2. Run a fast **collision legalizer** (zero-overlap projection honoring anchor keepout, `0.30 mm` assembly gap, and 2-mil grid — 100% zero collisions!).
3. Rank all `K = 8` legalized candidates + the current Rust `RELAXED` baseline using **`PCBLayoutCritic` (`layout_score`)** AND verify top-2 through **real Rust `eda-core-cli.exe` `ROUTE3D` copper router**!
4. Pick the highest-quality zero-collision, maximally routable layout!

### 3. Hard Quality Gates for Route 1 + Route 2 (Evaluated on `bench_100` + `v2_test` + `CODER AK5552`!)
| Gate | Metric | Hard Minimum Target |
|---|---|---|
| **G1. 100-Board Rust Bench** | Zero-collision rate on 100 unseen subcircuits | **100.0%** (0 overlaps!) |
| **G2. Flow-Matching Geometric Fidelity** | Median passive centroid error vs human engineer (`v2_test` & `bench_100`) | `< 1.8 mm` (and strictly closer to human layout than current heuristic `RELAXED`!) |
| **G3. End-to-End 3D Copper Routability (`bench_100`)** | Best-of-8 Flow+Critic vs Current Rust `RELAXED` | **Higher or equal copper completion rate** (`>= +2.0%` or `>= 95%`), **lower or equal via count**, and **higher `PCBLayoutCritic` score (`win rate >= 70%` across 100 boards!)** |
| **G4. `PCBLayoutCritic` Accuracy** | Pairwise `human > degraded` acc (`v2_test`) / Node Defect Macro-AUC | Acc **`>= 93.0%`**, Node Defect Macro-AUC **`>= 0.92`** |
| **G5. `CODER (AK5552)` Showcase** | Real-world blind test | Zero collisions, 24/24 copper routed, `HF -> Bulk -> RC Feed` preserved, higher critic score than degraded baselines |
| **G6. Pure-Rust ONNX Contract** | `pcb_layout_critic.onnx` (`< 5 MB`) & `subcircuit_flow_placer.onnx` (`< 9 MB`) | Opset 17, 100% pure-Rust safe ops, PyTorch vs ORT diff `< 1e-4`, CPU latency verified |

---

## Deliverables
- `tools/pcb-layout-gen-lab/src/*` (clean, modular, resumable scripts)
- `tools/pcb-layout-gen-lab/artifacts/pcb_layout_critic.onnx` (`< 5 MB`)
- `tools/pcb-layout-gen-lab/artifacts/subcircuit_flow_placer.onnx` (`< 9 MB`)
- `tools/pcb-layout-gen-lab/artifacts/eval_route12_metrics.json`
- `tools/pcb-layout-gen-lab/reports/bench_100_baseline.md`
- `tools/pcb-layout-gen-lab/reports/eval_route12_report.md` (full ablation: Human GT vs Current Rust `RELAXED` vs Single-Shot Flow vs Best-of-8 Flow+Critic vs Hybrid `max(RELAXED, Flow-Best-of-8)` via Critic!)
