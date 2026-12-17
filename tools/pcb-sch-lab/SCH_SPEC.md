# Improved Schematic Layout ML Quality Specification
# `SchLayoutGPS` (Pin-Axis & Block-Coupled Structure Prior) + Deterministic Orthogonal Compiler + `SchCriticGNN` (Human-Readability Aesthetic Critic)

> **Scope**: Strictly isolated inside `e:\rwkk\tools\pcb-sch-lab\`.
> **Read-Only Shared Resources**:
> - Python env: `e:\rwkk\tools\pcb-gnn-lab\.venv\Scripts\python.exe` (PyTorch cu128, RTX 5060 Ti 16 GB)
> - Existing `.kicad_sch` corpus (READ-ONLY — NEVER write or delete anything inside `tools/pcb-gnn-lab/` or `tools/pcb-layout-gen-lab/`!):
>   `e:\rwkk\tools\pcb-gnn-lab\data\manifest_v2.json`, `splits_v2.json`, `raw_v2_sch/` (`5,550+` `.kicad_sch` sheets across `2,931+` boards!)
> - Optional targeted crawl (into `tools/pcb-sch-lab/data/extra_sch/` ONLY, if needed after strict aesthetic filtering to reach `>= 2,000` high-aesthetic sheets from reputable open-hardware orgs like `greatscottgadgets`, `OLIMEX`, `sparkfun`, `adafruit`, `wntrblm`, `mnt`, `1bitsquared`, `glasgowembedded`).
> **Hard Boundaries**:
> - **NEVER modify `packages/`, `scripts/`, `release/`, `tools/pcb-gnn-lab/`, or `tools/pcb-layout-gen-lab/`!**
> - **NEVER run `git commit` or `git push`** (Main coordinator audits and integrates after completion).
> - **STRICT GPU COURTESY RULE (ZERO OOM)**: Sister Kitty #1 (`v2.1` in `tools/pcb-gnn-lab/`) and Sister Kitty #2 (`Route 1+2` in `tools/pcb-layout-gen-lab/`) share the single RTX 5060 Ti 16 GB!
>   - **Execute ALL CPU work FIRST** (Stage 1 full `.kicad_sch` AST parser + Stage 2 strict aesthetic quality filter & 50-sheet human-readable audit + Stage 3 Pin-Axis/Block/Whitespace dataset + 6 schematic-specific Critic hard-negative generator + Deterministic Orthogonal Compiler baseline).
>   - **BEFORE launching ANY CUDA training**, verify BOTH:
>     1. `nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits` `< 3000` MiB, AND
>     2. No active `python` process running `train_and_export_v2`, `train_critic`, or `train_flow` exists!
>   - If GPU is busy, wait cleanly on a timer/poll until VRAM is released, then take exclusive ownership of the 16 GB GPU cleanly!

---

## 0. Heartbeat & Zero-Leakage Discipline

- Continuously update `e:\rwkk\tools\pcb-sch-lab\artifacts\status.json` (`stage`, `sheets_parsed`, `sheets_aesthetic_kept`, `sch_layout_val_metrics`, `sch_critic_val_metrics`, `compiler_bench_metrics`, `updated_at`).
- **Zero-Leakage Law**: Strictly group `train / val / test` splits by **GitHub repository** (inheriting `splits_v2.json`'s locked test repos so NO test repo ever enters train/val!). Hold out **50 top-tier unseen human sheets** (`test_bench_50`) for full end-to-end schematic compilation & readability benchmarking!

---

## Five Mandatory Architectural Improvements (Fixes over Naive Schematic GNN)

### Improvement 1: Cross-EDA Symbol-Invariant **Pin-Axis Intent** (NO Raw KiCad `0/90/180/270 + mirror` Leakage!)
KiCad and EasyEDA Pro (LCEDA/JLCPCB) have DIFFERENT default symbol orientations (`R` is vertical in KiCad `0°`, often horizontal in EasyEDA; IC pin-side layouts & multi-unit splits differ completely!).
- **NEVER predict raw KiCad absolute rotation angles for passives!**
- Instead, predict **Symbol-Agnostic Pin-Axis Intent**:
  - For 2-pin passives (`R/C/L/FB/D/LED`):
    - `axis_intent ∈ {0: horizontal_signal_flow, 1: vertical_to_power_up, 2: vertical_to_gnd_down, 3: bridge_between_pins, 4: vertical_signal_flow}`
    - `polarity_flip ∈ {0: pinA_left_or_top, 1: pinB_left_or_top}` (canonicalized against net roles: higher-voltage / upstream-flow pin goes TOP or LEFT!)
  - For multi-pin ICs / Op-Amps / Transistors:
    - Feed each symbol's **actual intrinsic pin-side distribution** `(frac_pins_left, frac_pins_right, frac_pins_top, frac_pins_bottom, body_w, body_h, is_multi_unit)` as input features (identically available in EasyEDA via `lib_Symbol.getGeometry` / `eda_component_pins`!).
    - Predict **relative peripheral attachment slot `(side ∈ {L,R,T,B}, offset_steps)`** anchored to the target symbol's actual pin side + binary **`suggest_mirror_x`** ONLY when mirroring reduces signal backtracking!

### Improvement 2: Strict **Aesthetic Quality Filter** (Keep Only Truly Clean Human Schematics!)
GitHub open-source `.kicad_sch` files vary wildly in visual cleanliness. Do NOT treat messy spaghetti schematics as positive examples!
- Build `src/sch_aesthetic_filter.py` computing deterministic quality metrics on every parsed `.kicad_sch` sheet:
  1. `orthogonal_wire_ratio >= 0.98` (reject 45°/diagonal spaghetti wires)
  2. `comp_overlap_count == 0` (zero overlapping symbol bboxes)
  3. `power_up_gnd_down_ratio >= 0.85` (VCC/power flags point UP, GND flags point DOWN)
  4. `wire_crossing_density` below clean threshold (reject tangled spiderwebs)
  5. `healthy_connectivity_ratio`: reject pure "island-of-net-labels" schematics (where `< 35%` of non-power/non-GND local 2-pin nets use real wires) AND reject giant unsegmented dumps (`> 120` symbols cramped onto one A4 sheet)
  6. `four_way_junction_ratio < 0.05` (clean schematics avoid ambiguous 4-way wire crosses)
- Keep **strictly verified top-aesthetic sheets** (target **`>= 2,000` clean sheets**; if existing `5,550+` sheets yield `< 2,000` clean sheets after strict filtering, supplement from high-star open-hardware repos into `data/extra_sch/`).
- Emit **`reports/sch_data_audit_50.md`** inspecting 50 kept vs 20 rejected sheets to verify filter precision!

### Improvement 3: Model **Text/Label Footprint, Power-Flag Clearance & Whitespace Channels**
60% of ugly schematics fail because text/labels collide with wires or pins!
- Include per-node & per-net **text/whitespace features**:
  - `est_ref_val_text_width`, `max_net_label_len`, `power_flag_count_needed`, `pin_density_per_side`!
- Supervise per-component **local clearance / whitespace demand** (`spacing_x_grid`, `spacing_y_grid`) so dense label corridors get breathing room in the deterministic compiler.

### Improvement 4: **Block-Coupled Hierarchical Wire-vs-Label Decision** (No Torn Subcircuits!)
- NEVER predict `direct_wire` vs `net_label` independently per edge!
- Couple Head 1 (**Functional Block Affinity** `P(same_block | u, v)` supervised from KiCad `rectangle` block frames + spatial density clusters + hierarchical sheets!) with Head 4 (**Net Connection Policy**):
  - **Within the same functional block**: non-power/non-GND low-fanout nets (`deg <= 4`) default to **`direct_wire`**; global power/GND default to **`local_power_flag`**!
  - **Cross-block or high-fanout nets (`deg >= 5`)**: model predicts `net_label` vs `wire_bus` vs `direct_wire` using full block + signal-flow context, preventing torn half-wired local RC/divider/op-amp blocks!

### Improvement 5: End-to-End **Deterministic Orthogonal Layout Compiler** + **6-Mode Schematic Aesthetic Critic (`SchCriticGNN`)**
Close the loop between `SchLayoutGPS` and real EasyEDA Pro placement!
1. Build **`src/sch_compiler.py`** (pure deterministic Python, designed to port 1:1 to `edaSchematicWriteService.ts` / Rust):
   - Consumes `SchLayoutGPS` outputs (`block_clusters`, `flow_rank_x`, `rail_level_y`, `pin_axis_intent`, `attachment_slots`, `wire_vs_label_policy`, `whitespace_grid`).
   - Runs: Block partitioning → Left-to-right DAG rank ordering → Vertical power-up / GND-down layering → Anchor-to-peripheral pin alignment (`solveOriginForPinAlign` equivalent) → Text/power-flag collision-free grid spacing → Orthogonal Manhattan wire routing with crossing minimization → **Iterative Local Search / Simulated Annealing guided by `SchCriticGNN`**!
2. Build **`src/sch_critic_dataset.py`** generating **6 schematic-specific readability failure modes** (NOT just random jitter!):
   1. `power_gnd_inverted` (power flag pointing down / GND pointing up or cap flipped upside-down)
   2. `signal_backflow` (swap left-to-right signal flow so outputs sit left of inputs)
   3. `torn_wire_vs_label` (break a clean local wired RC/divider into detached net-label islands, OR force a cross-sheet long wire slashing across 8 components)
   4. `wire_through_body_or_4way_cross` (shift component onto wire path or introduce ambiguous 4-way T/cross wire junctions)
   5. `label_text_or_flag_collision` (crowd parts/labels so RefDes/NetLabels collide with wires/pins)
   6. `symmetry_or_alignment_broken` (misalign parallel decoupling banks, resistor ladders, or differential op-amp channels)

---

## Model Contracts (Pure-Rust / TS ONNX Opset 17 Compatible!)

Both models MUST use **GraphGPS (Edge-Biased Graph Transformer + Local MPNN)** with strictly pure standard ONNX opset 17 ops (`ManualLayerNorm`, `x * sigmoid(x)`, explicit `MatMul` attention, NO `LayerNormalization` / `FlashAttention` / `Einsum` / custom ops) and block-diagonal `attn_mask` during batched training!

### Model 1: `artifacts/sch_layout_gps.onnx` (`< 8 MB`, CPU P50 `< 4 ms`)
- Backbone: 6-Layer 4-Head Edge-Biased GraphGPS (`H=128`) over bipartite Component-Net graph (`node_feats`, `adj`, `pin_side_feats`).
- 5 Joint Heads:
  1. `block_pair_logits`: pairwise same-functional-block affinity (for automatic clustering / multi-block framing)
  2. `flow_coords`: `[flow_rank_x ∈ [0,1], rail_level_y ∈ [-1,+1]]` (left-to-right signal flow + top-power / bottom-GND hierarchy)
  3. `pin_axis_logits`: 5-class symbol-agnostic `axis_intent` + 2-class `polarity_flip` + binary `suggest_mirror_x`
  4. `net_policy_logits`: 3-class net connection policy (`direct_wire`, `net_label`, `local_power_flag`) coupled with block affinity
  5. `slot_prior`: `[attach_side(4), dist_grid_x, dist_grid_y, spacing_x, spacing_y]` (peripheral anchor slot + label-aware whitespace!)

### Model 2: `artifacts/sch_critic_gnn.onnx` (`< 5 MB`, CPU P50 `< 2.5 ms`)
- Backbone: 4-Layer 4-Head Edge-Biased GraphGPS (`H=128`) over placed schematic geometry (component bboxes, pin coords, wire segments, crossings, text bboxes, power-flag orientations).
- 2 Joint Heads:
  1. `readability_score`: scalar global readability score (Bradley-Terry pairwise preference loss `human_clean > degraded`)
  2. `node_defect_logits`: `[N, 6]` per-component defect localization (identifies Top-K ugliest components & exact defect type to drive both SA refinement AND Stage 1 / Schematic Agent self-review!)

---

## Hard Quality Gates (Evaluated on Unseen Repo-Grouped `test` + `test_bench_50`)

| Gate | Metric | Hard Minimum Target |
|---|---|---|
| **G1. Curated Dataset** | Clean high-aesthetic `.kicad_sch` sheets / zero repo leakage | `>= 2,000` clean sheets, `0` repo leakage vs `splits_v2` test, `reports/sch_data_audit_50.md` verified `>= 90%` clean |
| **G2. `SchLayoutGPS` Accuracy** | Pin-Axis Intent Acc / Net Policy Macro-F1 / Flow Spearman-ρ / Block Pair AUC | Pin-Axis **`>= 88%`**, Net Policy Macro-F1 **`>= 0.85`**, Flow `ρ >= 0.78`, Block AUC **`>= 0.90`** |
| **G3. `SchCriticGNN` Accuracy** | Pairwise `clean > degraded` Acc / 6-Class Node Defect Macro-AUC | Pairwise Acc **`>= 94.0%`**, Node Defect Macro-AUC **`>= 0.92`** |
| **G4. End-to-End Compiler + Critic (`test_bench_50`)** | Compiled schematics vs Heuristic-Only Baseline (without GNN/Critic) | **100% zero component overlap & 100% netlist equivalence**, **`>= 30%` reduction in wire crossings**, **`>= 20%` shorter Manhattan wirelength**, **`>= 85%` `SchCriticGNN` win rate** vs heuristic-only baseline |
| **G5. Cross-EDA Generalization** | Simulated EasyEDA Pro symbol rotation test (rotating all default `R/C` symbols `90°`!) | **Zero degradation** in Pin-Axis accuracy & compiled schematic visual quality (proving true symbol-invariance!) |
| **G6. Pure-Rust / TS ONNX Contract** | `sch_layout_gps.onnx` (`< 8 MB`) & `sch_critic_gnn.onnx` (`< 5 MB`) | Opset 17, 100% safe standard ops, PyTorch vs ORT diff `< 1e-4`, single-thread CPU P50 `< 4.0 ms` |

---

## Deliverables
- `tools/pcb-sch-lab/src/*` (clean, modular, resumable scripts)
- `tools/pcb-sch-lab/artifacts/sch_layout_gps.onnx` (`< 8 MB`)
- `tools/pcb-sch-lab/artifacts/sch_critic_gnn.onnx` (`< 5 MB`)
- `tools/pcb-sch-lab/artifacts/eval_sch_metrics.json`
- `tools/pcb-sch-lab/reports/sch_data_audit_50.md`
- `tools/pcb-sch-lab/reports/eval_sch_report.md` (full metrics + cross-EDA 90°-rotated symbol invariance test + before/after ASCII or SVG visual comparison on `test_bench_50`!)
