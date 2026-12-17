# pcb-gnn-lab

Independent laboratory for lightweight PCB netlist GNN subcircuit role classification, passive-to-`(IC, Pin)` ownership scoring (including shared power rail decoupling), and local topology template retrieval — aligned with `eda-core` platform-independent features and `tract-onnx` (ONNX opset 17).

## Environment Setup

```powershell
cd e:\rwkk\tools\pcb-gnn-lab
uv venv --python 3.12 .venv
uv pip install --python .venv\Scripts\python.exe torch --index-url https://download.pytorch.org/whl/cu128
uv pip install --python .venv\Scripts\python.exe numpy scipy scikit-learn onnx onnxruntime onnxscript tqdm requests
```

## End-to-End Pipeline

```powershell
# Stage 1: Collect 450 open-licensed routed .kicad_pcb boards + repo-grouped 70/15/15 split
.venv\Scripts\python.exe -u -m src.collect_boards --target 450

# Stage 2: Parse boards, extract IC-centric subgraphs, auto-label, emit reports/label_audit_50.md
.venv\Scripts\python.exe -u -m src.build_dataset --workers 8

# Stage 3a: Train lightweight dense GNN on CUDA vs Rule Baseline & export ONNX opset 17
.venv\Scripts\python.exe -u -m src.train_and_export --epochs 80 --batch-size 16 --hidden-dim 112 --layers 4

# Stage 3b: Build local topology template library & vector index (< 3 MB, train+val only)
.venv\Scripts\python.exe -u -m src.templates --max-per-family 120

# Stage 3c: Run CODER (AK5552) isomorphic ONNX verification & generate reports/eval_report.md
.venv\Scripts\python.exe -u -m src.verify_coder_ak5552
```

## Key Artifacts

- `artifacts/subcircuit_gnn.onnx`: 2.56 MB, ONNX opset 17, 14 basic standard operators (`tract-onnx` zero-custom-op safe)
- `artifacts/templates.jsonl` + `artifacts/template_index.npz`: 526 templates across 5 families, 1.44 MB total
- `reports/label_audit_50.md`: 50-sample balanced label audit table
- `reports/eval_report.md`: Complete unseen test comparison, ONNX verification, and `CODER` (AK5552) benchmark
