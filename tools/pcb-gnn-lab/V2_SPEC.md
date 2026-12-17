# PCB GNN v2 Long-Horizon Quality Specification (5,000-Board GraphGPS + Placement Prior)

> **Scope**: Isolated ML research & training pipeline strictly inside `e:\rwkk\tools\pcb-gnn-lab\`.
> **Hard Boundary**: **DO NOT modify `packages/`, `scripts/`, `release/`, or v1 frozen files (`data/manifest.json`, `data/splits.json`, `src/model.py`, `src/train_and_export.py`, `src/collect_boards.py`, `src/build_dataset.py`, `src/templates.py`, `artifacts/train_eval_metrics.json`, `reports/eval_report.md`, `reports/external_val_rl_pcb.md`).** Create new `*_v2.py` modules, `data/*_v2*`, `checkpoints_v2/`, `artifacts/v2/`, and `reports/*_v2.md` so v1 remains 100% intact and reproducible!
> **Quality First**: Time and compute budget are generous (8–14+ hours on local RTX 5060 Ti 16 GB). **Never cut corners on data cleanliness, label purity, zero-leakage assertions, ablations, or numerical parity.**

---

## 0. Environment & Resource Guardrails

- **Python**: Always use `e:\rwkk\tools\pcb-gnn-lab\.venv\Scripts\python.exe` (PyTorch cu128, RTX 5060 Ti 16 GB).
- **Disk Hygiene**: Only download `.kicad_pcb` (`5 KB .. 15 MB`) and co-located KiCad 6/7/8 `.kicad_sch` (`<= 4 MB`). **Strictly skip** `.step`, `.stp`, `.wrl`, `.3dshapes`, `.gbr`, `.pdf`, `.png`, `.zip`, `.kicad_prl`, `.kicad_pro`. Periodically verify `0` `.step/.wrl` files under `data/`.
- **Resumable Checkpoints**: Every long stage (P1 crawl, P2 parse/label, P3 multi-seed training) MUST checkpoint progress to disk frequently so any transient network/rate-limit hiccup resumes cleanly from where it stopped.
- **Status Heartbeat**: Maintain a lightweight JSON status file `tools/pcb-gnn-lab/artifacts/v2/status_v2.json` updated at each milestone (stage, boards_collected, sch_matched, current_exp, best_val_metrics, updated_at) so external watchdogs can audit progress cleanly.

---

## P1. 5,000-Board Multi-Domain Dataset + Co-Located `.kicad_sch` Collection

### Target Scale & Reuse
- **Reuse all 450 v1 boards** (`data/manifest.json` + `data/raw/`) as the initial seed set, and also fetch co-located `.kicad_sch` for those 450 v1 boards when present in their original repos.
- **Collect +4,550 additional unique, routed, open-licensed `.kicad_pcb` boards** into `data/raw_v2/` → **Total target: `5,000` boards** (hard floor `>= 4,500`).
- **Co-located `.kicad_sch` target**: `>= 1,200` boards with verified KiCad 6/7/8 `.kicad_sch` symbol coordinates (`>= 60%` component RefDes overlap with parsed `.kicad_pcb`).

### GitHub API Quota & Discovery Strategy
- Use GitHub token via `gh auth token` + **Repo Search API** (`30 req/min`) + **Git Trees API** (`recursive=1`, Core `5,000 req/hr`) + direct `raw.githubusercontent.com` downloads (does NOT consume REST Core quota).
- **Break the 1,000-result Repo Search cap** by slicing queries across:
  - **7+ Hardware Domains**: Audio Codec/DAC/ADC/Synth, MCU/STM32/RP2040/ESP32/nRF52/FPGA, Power/DC-DC/BMS/PMIC/Motor-FOC/ESC, USB-C/PD/Ethernet/CAN/RS485/RF/SDR/LoRa/GNSS, Analog/Op-Amp/Instrumentation/Sensor/IMU/DAQ, Robotics/Drone-FC/Carrier-CM4, Open-Hardware Orgs (`greatscottgadgets`, `OLIMEX`, `wntrblm`, `mnt`, `glasgowembedded`, `open-sdr`, `betaflight`, `px4`, `moddevices`, `bela`, `electrosmith`, `pololu`, `pimoroni`, `UnexpectedMaker`, `soldered`, `1bitsquared`, `bitcraze`, `machdyne`, `arturo182`, `alpenglow`, `sparkfun`, `adafruit`, `seeed-studio`, etc.).
  - **Date × Star windows** (e.g., `created:2018-01-01..2020-12-31`, `2021-01-01..2022-06-30`, ..., `2025-07-01..2026-12-31`, `stars:>=20`, `stars:5..19`, `stars:1..4`, plus targeted `stars:0` only for rich domains).
  - Always exclude GitHub forks (`fork:false` in query + check `repo["fork"] is False`).
- **Automatic rate-limit backoff**: Respect `X-RateLimit-Remaining` and `X-RateLimit-Reset` cleanly; checkpoint `data/manifest_v2.json` and crawl cursor every 50 boards.

### Strict Anti-Trash & Anti-Leakage Quality Filters
1. **License Allowlist (Strict Open-Source)**:
   `MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `CERN-OHL-1.2`, `CERN-OHL-P-2.0`, `CERN-OHL-S-2.0`, `CERN-OHL-W-2.0`, `CC-BY-4.0`, `CC-BY-3.0`, `CC-BY-SA-4.0`, `CC-BY-SA-3.0`, `ISC`, `TAPR-OHL-1.0`, `Unlicense`, `CC0-1.0` (verified via GitHub SPDX or root `LICENSE*` text; reject NC/ND/unlicensed).
2. **Board Quality Filter** (reject garbage BEFORE keeping):
   - Skip paths containing `/backup/`, `/old/`, `/archive/`, `/template/`, `/panel/`, `_autosave`, `-bak`.
   - File size: `5 KB <= .kicad_pcb <= 15 MB`.
   - Real routed copper: `segment_count >= 25` AND `routed_net_ratio >= 0.70` (at least 70% of multi-pad nets have copper segments).
   - Real IC + passive density: `>= 1` real IC (`pin_count >= 4`, non-DNP) AND `>= 6` real passives (`R/C/L/FB/XTAL/TVS`).
   - **Anti-keyboard / anti-LED-matrix / anti-breakout guard**: Reject boards where `>= 70%` of components are switches/LEDs/headers/mounting-holes/testpoints or where `ic_count == 0`.
3. **Diversity Caps**:
   - At most **6 boards per repo** (`max_per_repo = 6`).
   - At most **30 boards per GitHub owner/org** (`max_per_org = 30`).
4. **3-Tier Deduplication (Zero Clone Leakage)**:
   - Exact `.kicad_pcb` SHA-256 deduplication.
   - **Structural Netlist Fingerprint** deduplication: SHA-1 of sorted `(category, pin_count, value_bucket)` + top net-degree signature, preventing hardware revisions (`rev1`/`rev2`) or copy-pasted reference designs from duplicating across splits.
   - **Hard Benchmark Locks (ZERO Leakage)**:
     - Load `data/splits.json` (`v1_test_68`: 68 boards, 48 repos) AND `data/external_val/rl_pcb/` (9 boards, `LukeVassallo/RL_PCB`).
     - Compute repo set + structural fingerprint set for `v1_test_68` and `RL_PCB`.
     - **NONE** of `v1_test_68` repos/boards/fingerprints or `RL_PCB` repos/boards/fingerprints may EVER appear in `v2_train` or `v2_val`!
     - `v2_splits.json` MUST be strictly grouped by `(repo, structural_fingerprint_cluster)` with:
       - `test`: **strict superset of `v1_test_68`** (~12%, ~600 boards total, explicitly flagging `is_v1_test_68: true` for apples-to-apples comparison)
       - `val`: ~12% (~600 boards)
       - `train`: ~76% (~3,800 boards)

---

## P2. Labeler v2 Fixes, Schematic Parser & 100-Sample Quality Audit

### 4 Mandatory Fixes in `auto_labeler_v2.py` + `schema_v2.py`
1. **Power-rail regex upgrade**: Extend `classify_net` to recognize `V_<domain>` rails (`V_IMU`, `V_ANA`, `V_DIG`, `V_IO`, `V_3V3`, `V_5V`, `V_BAT`, `V_SYS`, `V_REF`, `V_BUS`, `V_MEM`, `V_CORE`, `V_AUX`, `V_RF`, `V_MCU`, `V_SENSOR`, `V_LED`, `V_DRV`, `V_LOGIC`) while guarding against sense/control signals (`V_SENSE`, `V_DET`, `V_MON`, `V_FB`, `V_DIV`, `V_ADC`, `V_EN`, `V_PG`, etc.). Keep anonymous nets (`$...`, `Net-(...)`, `unconnected-...`) strictly `(False, False)`.
2. **Signal-side RC/LC low-pass & anti-aliasing filters**: Recognize BOTH power-side (`PWR -> R/FB/L -> intermediate_net -> C(->GND) + IC_pin`) AND **signal-side RC/LC filters** (`EXT_SIG/IC -> R/FB/L -> intermediate_net -> C(->GND) + IC_pin`, e.g., `RL_PCB` `MCP3564R` / `MAX31856` front-ends where `is_power=0, is_gnd=0` on the filter node).
3. **Eliminate 0Ω parallel data-bus false `diff_pair_leg`**: Do NOT label 0Ω jumpers (`R <= 1Ω` with non-diff net names) or multi-bit parallel buses (`D0..D7`, `A0..A15`, `IO0..IO7`, `GPIO0..7`, `SEG0..7`, `LED0..7`) as `diff_pair_leg`. Require either genuine differential pair net names OR symmetric pair of non-0Ω series resistors (`1Ω < R <= 10kΩ`) / common-mode chokes on adjacent IC signal pins (`deg <= 4`).
4. **Complete Physical `PlacementGT` Supervision**:
   For every passive owned by an IC in the subgraph, extract and validate:
   - `pin_dist_mm` (clamped `[0.0, 50.0]`, supervised as `log1p(pin_dist_mm)`)
   - `rel_orientation_idx` (`0 = radial_inward`, `1 = radial_outward`, `2 = tangential`, `-1 = unknown/masked`)
   - `chain_rank_norm` (`rank / max(1, chain_len - 1)` in `[0.0, 1.0]` for RC/LC chains with `len >= 2`, `-1.0 = masked`)
   - `same_layer` (`1.0` if passive copper layer == owner IC copper layer else `0.0`)

### Co-Located `.kicad_sch` Parser (`kicad_sch_parser.py`)
- Parse KiCad 6/7/8 S-expression `.kicad_sch` (including hierarchical child sheets referenced by `(sheet (property "Sheetfile" ...))`).
- Extract `(ref -> (sheet_id, sch_x_mm, sch_y_mm))` for placed symbols (ignoring power symbols `#PWR*`, `#FLG*`, DNP).
- **Sanity guard**: Only attach schematic coordinates to a board if `matched_refs / total_pcb_ic_and_passive_refs >= 0.60`.
- **4 New `pair_feats` Dimensions (`[16..19]`, appended AFTER unchanged v1 `[0..15]`)**:
  - `pair_feats[16] = has_sch_coords` (`1.0` if both passive & candidate IC exist in validated schematic, else `0.0`)
  - `pair_feats[17] = sch_same_sheet` (`1.0` if same `sheet_id`, else `0.0`)
  - `pair_feats[18] = sch_dist_norm`:
    - If `has_sch_coords == 0`: `0.0`
    - Else if `sch_same_sheet == 1`: `min(2.0, math.hypot(dx, dy) / max(10.0, sheet_diag_mm * 0.25))` (normalized sheet distance)
    - Else (different sheet): `2.0`
  - `pair_feats[19] = sch_rank_inv`:
    - If `has_sch_coords == 0`: `0.0`
    - Else: `1.0 / (1.0 + rank)` where `rank ∈ {0, 1, ...}` is this candidate IC's proximity rank among ALL candidate ICs for this passive (`same_sheet` preferred, then smaller Euclidean schematic distance; ties share rank).

### 100-Sample Label Audit (Mandatory Gate Before P3)
- Emit `tools/pcb-gnn-lab/reports/label_audit_100_v2.md` with **100 stratified samples** (10 per role class + explicit edge cases covering `V_*` rails, signal-side RC filters, 0Ω bus jumpers, shared-rail decoupling, and `PlacementGT` orientation/distance/chain-rank).
- Programmatically + manually verify `>= 92%` label precision and `0` regressions on the 4 fixed v1 bugs before launching P3 training!

---

## P3. `SubcircuitGPSv2` Architecture, Pure-Rust ONNX Contract & 4-Experiment Ablation

### Strict ONNX Opset 17 & Pure-Rust `gnn.rs` Contract (DO NOT DEVIATE!)
Production inference runs inside **zero-dependency pure-Rust `packages/eda-core/src/gnn.rs`** (`#![forbid(unsafe_code)]`, reads ONNX Protobuf initializers directly by name).

1. **Exact ONNX Graph I/O Names & Shapes**:
   - **Inputs**:
     - `node_feats`: `float32[N, 32]` (exact same 32 dims as v1!)
     - `adj`: `float32[4, N, N]` (exact same 4 relations as v1!)
     - `pair_indices`: `int64[M, 3]` (`passive_idx, ic_idx, shared_net_idx`)
     - `pair_feats`: `float32[M, 20]` (v1 dims `[0..15]` + schematic dims `[16..19]`)
   - **Outputs**:
     - `role_logits`: `float32[N, 10]`
     - `ownership_logits`: `float32[M]`
     - `graph_embedding`: `float32[64]` (L2-normalized)
     - `placement_prior`: `float32[N, 6]` (`[pred_log_dist_mm, orient_logit_0, orient_logit_1, orient_logit_2, pred_chain_rank_logit, same_layer_logit]`)

2. **Exact Architecture & Weight Naming (`SubcircuitGPSv2` in `src/model_v2.py`)**:
   - **NO `LayerNormalization` op** — use `ManualLayerNorm` (`ReduceMean/Sub/Mul/Add/Sqrt/Div`).
   - **NO `SiLU`/`Swish` fused op** — use `x * torch.sigmoid(x)`.
   - **NO `ScaledDotProductAttention` / `FlashAttention` / `Einsum` op** — use explicit `MatMul`, `Reshape`, `Transpose`, `Add`, `Mul`, `Softmax`.
   - **CRITICAL Batch-Training Masking Rule**:
     - During block-diagonal batched training (`collate_block_diagonal`), pass `attn_mask: float32[N_tot, N_tot]` (`0.0` where `graph_id[i] == graph_id[j]`, `-1e4` across distinct graphs!) into global self-attention so nodes NEVER attend across different graphs!
     - During single-subgraph ONNX export, `attn_mask=None` (all `N` nodes belong to the same subgraph), so the exported ONNX graph takes ONLY the 4 inputs above and matches batched masked forward to `< 1e-6`!
   - **Exact Module Attribute Names** (preserves deterministic ONNX initializer names for pure-Rust `gnn.rs`):
     - `input_proj`: `Linear(32, H)`
     - `input_norm`: `ManualLayerNorm(H)`
     - `layers.{i}` (`i = 0 .. L-1`, `SubcircuitGPSLayer`):
       - **Local 4-Rel MPNN branch**:
         - `layers.{i}.msg_proj`: `Linear(H * 5, H)`
         - `layers.{i}.gate_proj`: `Linear(H * 2, H)`
         - `layers.{i}.norm_local`: `ManualLayerNorm(H)`
         - Computation: `h_loc = norm_local(h + gate * msg)` (residual local MPNN)
       - **Global Edge-Biased Multi-Head Self-Attention branch (`num_heads = 4` for deploy, `8` for teacher)**:
         - `layers.{i}.q_proj`: `Linear(H, H)`
         - `layers.{i}.k_proj`: `Linear(H, H)`
         - `layers.{i}.v_proj`: `Linear(H, H)`
         - `layers.{i}.edge_bias`: `nn.Parameter(torch.zeros(num_heads, 4))` — structural bias `B[h, i, j] = sum_r edge_bias[h, r] * adj[r, i, j]` computed via explicit `MatMul(edge_bias, adj.reshape(4, N*N)).reshape(num_heads, N, N)`!
         - `layers.{i}.attn_out_proj`: `Linear(H, H)`
         - `layers.{i}.norm_attn`: `ManualLayerNorm(H)`
         - Computation: `h_glob = norm_attn(h + attn_out_proj(MHSA(h, bias=B)))`
       - **Fusion + FFN**:
         - `h_mid = 0.5 * (h_loc + h_glob)` (parameter-free balanced GraphGPS fusion!)
         - `layers.{i}.ffn1`: `Linear(H, H * 2)`
         - `layers.{i}.ffn2`: `Linear(H * 2, H)`
         - `layers.{i}.norm_ffn`: `ManualLayerNorm(H)`
         - Computation: `h = norm_ffn(h_mid + ffn2(silu(ffn1(h_mid))))`
     - **Head 1 (`role_logits`)**: `role_fc1(H + 32 -> H)`, `role_norm(H)`, `role_fc2(H -> 10)`
     - **Head 2 (`ownership_logits`)**: `own_fc1(H * 5 + 20 -> H)`, `own_norm(H)`, `own_fc2(H -> H // 2)`, `own_fc3(H // 2 -> 1)`
     - **Head 3 (`graph_embedding`)**: `graph_fc1(H * 2 -> 64)` + L2-normalize (`anchor_h = h[0]`, `mean_h = h.mean(dim=0)`)
     - **Head 4 (`placement_prior`)**: `prior_fc1(H + 32 -> H)`, `prior_norm(H)`, `prior_fc2(H -> 6)`
   - **Export verification**: Allowed ONNX op set strictly subset of:
     `MatMul, Gemm, Add, Sub, Mul, Div, Sqrt, Pow, Sigmoid, Relu, Tanh, Softmax, ReduceMean, ReduceSum, Concat, Gather, Slice, Squeeze, Unsqueeze, Reshape, Transpose, Shape, Constant, Cast, Clip, Where, Identity`.

### Training Recipe & 4 Controlled Ablation Experiments (RTX 5060 Ti 16 GB)
- **Schematic Modality Dropout**: During training, for **50%** of subgraphs that have `has_sch_coords == 1`, zero out `pair_feats[:, 16:20]`! Guarantee strong performance in BOTH pure-PCB mode (schematic OFF) and schematic-assisted mode (schematic ON).
- **Losses**:
  1. Role loss: Class-balanced Focal / Label-Smoothed Cross-Entropy (`label_smoothing=0.05`, mild inverse-sqrt class weights capped at `4.0`).
  2. Ownership loss: Listwise IC-level smooth-max ranking loss + exact `(IC, Pin)` ranking loss + calibrated BCE (extra weight `2.0x` on shared power rails).
  3. Embedding loss: Supervised Contrastive (SupCon) / Cosine similarity loss aligning `graph_embedding` with role-histogram + IC-family similarity.
  4. Head 4 Placement Prior loss (masked to valid GT passives): SmoothL1 (`log1p(dist_mm)`) + 3-class CE (`rel_orientation`) + BCEWithLogits (`chain_rank_norm` on RC/LC chains) + BCEWithLogits (`same_layer`).
- **4 Controlled Experiments**:
  - **Exp A (Data Scaling Baseline)**: Retrain v1 `SubcircuitGNN(H=112, L=4)` (extended to `pair_feats=20`) on v2 5,000-board dataset.
  - **Exp B (Direct Deploy Student)**: Train `SubcircuitGPSv2-Deploy(H=128, L=6, num_heads=4)` (~2.0M params, ~8 MB ONNX) directly on v2 dataset (AdamW, cosine decay + warmup, EMA, gradient clipping, early stopping on `v2_val`).
  - **Exp C (3-Seed Large Teacher Ensemble)**: Train 3 independent seeds of `SubcircuitGPSv2-Large(H=256, L=8, num_heads=8)` (~10M params) on RTX 5060 Ti with `torch.amp.autocast("cuda", dtype=torch.bfloat16)` + EMA.
  - **Exp D (Distilled Deploy Student)**: Distill the 3-seed Teacher Ensemble's soft `role_logits` (KL div, `T=2.0`), soft `ownership_logits` (KL/MSE), `placement_prior` (SmoothL1), and `graph_embedding` (cosine) + ground-truth loss into `SubcircuitGPSv2-Deploy(H=128, L=6, num_heads=4)`.
- **Winner Selection & Calibration**:
  - Pick the strictly better deployable student (**Exp B vs Exp D**) based on `v2_val` composite score (pure-PCB Macro-F1 + shared-rail Top-1 + Head 4 MAE).
  - Fit scalar Temperature Scaling (`T_role`, `T_own`) on `v2_val` and record ECE before/after in `artifacts/v2/calibration_v2.json`.
  - Export winner to `artifacts/v2/subcircuit_gps_v2.onnx` (opset 17, `< 10 MB`, PyTorch vs ORT max diff `< 1e-4` across ALL 4 outputs, single-thread ORT CPU P50 `< 4.0 ms`).

---

## P4. Expanded 7-Family Template Library v2 (`1,500–2,000` Templates)

- Mine strictly from **`v2_train + v2_val` ONLY** (ZERO boards from `v1_test_68`, `v2_test`, or `RL_PCB`!).
- **7 Canonical Families**:
  1. `audio_codec`
  2. `mcu_xtal_decoupling`
  3. `dcdc_buck_boost`
  4. `usb_esd_interface`
  5. `opamp_adc_frontend`
  6. `rf_matching_filter` (NEW: RF/LNA/LoRa/BLE/GNSS matching networks)
  7. `sensor_imu_power_mux` (NEW: IMU/MEMS/LDO/load-switch/BMS/fuel-gauge)
- Deduplicate templates within each family by IC + role-histogram + embedding cosine (`> 0.992`), keeping top `1,500–2,000` diverse, high-quality templates (`total combined size < 4.5 MB`).
- Export:
  - `artifacts/v2/templates_v2.jsonl`
  - `artifacts/v2/template_index_v2.npz`
  - `artifacts/v2/template_index_v2.bin` (exact pure-Rust **`PGIX` v1** little-endian binary: `b"PGIX"`, `version=1u32`, `count=u32`, `emb_dim=64u32`, `role_dim=10u32`, `embeddings[count*64 f32]`, `role_hists[count*10 f32]`, both L2-normalized!).

---

## P5. Mandatory Evaluation & Acceptance Gates (Before Completion)

Evaluate ALL 4 models (Rule Baseline v2, v1 ONNX, Exp A, Exp B, Exp C Teacher Ensemble, Exp D Distilled Winner) on:
1. **`v1_test_68`** (exact apples-to-apples vs v1, schematic OFF + schematic ON where matched)
2. **`v2_test`** (~600 unseen boards, BOTH pure-PCB schematic OFF and schematic ON)
3. **`RL_PCB` 9 external boards** (blind external val, pure-PCB)
4. **`CODER (AK5552)` EasyEDA real case** (blind real-world verification, including `R21/R22/R23/R24` symmetry & Head 4 placement priors!)

### Hard Acceptance Gates (Run `python -m src.v2_contract_check`!)
| Gate | Metric | Hard Minimum Threshold |
|---|---|---|
| **G1. Data & Leakage** | Unique routed boards / matched `.kicad_sch` | `>= 4,500` boards (target `5,000`), `>= 1,200` `.kicad_sch`, `0` test/RL_PCB/fingerprint leakage, `0` `.step/.wrl` files |
| **G2. Label Quality** | `reports/label_audit_100_v2.md` audited precision | `>= 92%` precision; all 4 v1 labeler defects verified fixed |
| **G3. `v1_test_68` (Pure-PCB)** | 10-class Macro-F1 / Ownership ROC-AUC / Shared-rail Top-1 | Macro-F1 `> 0.83` (v1 `0.773`), AUC `> 0.94` (v1 `0.903`), Shared Top-1 `> 0.30` (v1 `0.242`) |
| **G4. Schematic-ON (`v2_test`)** | Shared-rail `(IC, Pin)` Top-1 on sch-matched subset | `> 0.55` (and Pure-PCB mode shows `<= 0.5%` drop vs pure-PCB-only model) |
| **G5. Head 4 Placement Prior** | `dist_mm` MAE / 3-class orient acc / `same_layer` acc (`v2_test`) | MAE `< 1.8 mm`, orient acc `> 65%`, `same_layer` acc `> 88%` |
| **G6. External Blind Benchmarks** | `RL_PCB` 9-board Macro-F1 & Acc / `CODER` roles & owners | `RL_PCB` Macro-F1 `> 0.72` (v1 `0.606`), Acc `> 86%`; `CODER` `>= 26/27` roles, `>= 24/25` owners |
| **G7. ONNX + Rust Contract** | Size / Ops / Parity / Latency / `PGIX` v1 index | `< 10 MB`, 100% pure-Rust safe ops, max diff `< 1e-4` on all 4 outputs, ORT CPU P50 `< 4.0 ms`, `v2_contract_check.py` exits `0` |

Write complete ablation tables, confusion matrices, failure case analysis, and calibration results to **`tools/pcb-gnn-lab/reports/eval_report_v2.md`** and structured JSON metrics to **`tools/pcb-gnn-lab/artifacts/v2/train_eval_metrics_v2.json`**.
