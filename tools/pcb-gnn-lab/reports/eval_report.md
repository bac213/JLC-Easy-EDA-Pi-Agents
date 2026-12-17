# PCB Netlist GNN 子电路识别与拓扑模板检索实验评估报告 (`eval_report`)

## 1. 验收红线总览

| 验收项 | 指标要求 | 实测结果 | 状态 |
| --- | --- | --- | :---: |
| 开源真实板子规模与防泄漏切分 | 300~600 块完整布线板，按 repo 70/15/15 | **450 块板**（313 个独立 repo，train/val/test = 314/68/68，0 repo 泄漏） | PASS |
| ONNX 体积与算子约束 | `< 5 MB`，opset 17，零 PyG 自定义算子 (`tract-onnx` 兼容) | **2.557 MB**，opset 17，非标准算子 = 0 | PASS |
| PyTorch vs ONNXRuntime 数值精度 | `< 1e-4` | 最大绝对误差 **1.05e-05**（CODER 样例 `5.48e-06`） | PASS |
| 单次局部图 CPU 推理耗时 | `< 5 ms` | 测试集均值 **0.862 ms**（P50 `0.701 ms`，P95 `1.690 ms`）；CODER 样例 **0.892 ms** | PASS |
| 局部子图模板库与向量索引 | `< 3 MB`，覆盖 5 大高频子电路族 | **526 条模板**，总大小 **1.442 MB** (`templates.jsonl` + `template_index.npz`) | PASS |
| 未见测试集 GNN vs 规则基线 | Macro-F1 与共享电源轨归属 Top-1 显著超越 | Macro-F1: `0.6705` → **`0.7731`** (+0.1026)；共享电源轨 IC Top-1: `0.3487` → **`0.3620`**；(IC,Pin) Top-1: `0.1787` → **`0.2421`** | PASS |
| `CODER` (AK5552) 同构样例 ONNX 验证 | 纯匿名网表+零坐标输入跑通 | 角色识别 **25/27 (92.6%)**，专有/滤波网归属 **24/25 (96.0%)** | PASS |

## 2. 数据集与特征工程（严格对齐 `eda-core` 平台无关特征）

- **数据来源与许可**：通过 GitHub API (`gh`) 拉取并经完整布线门禁过滤（≥1 多脚 IC、≥8 无源件、≥40 铜走线、`routed_net_ratio ≥ 0.65`），共收集 **450 块**真实 `.kicad_pcb`（来自 **313 个**开源仓库）。许可分布：`{'CC-BY-SA-4.0': 19, 'MIT': 183, 'Apache-2.0': 55, 'CC-BY-4.0': 28, 'CERN-OHL-P-2.0': 54, 'CERN-OHL-S-2.0': 60, 'CERN-OHL-W-2.0': 10, 'BSD-3-Clause': 25, 'BSD-2-Clause': 6, 'CERN-OHL-1.2': 10}`。
- **防泄漏切分**：按仓库整组切分：`train = 314 板 (219 repos)`，`val = 68 板 (47 repos)`，`test = 68 板 (47 repos)`；经 SHA-256 与结构指纹去重断言 0 重叠。
- **子图与标注规模**：
  - `train`: 1882 个 IC 局部子图，33202 个无源件标签，177482 条候选归属对（共享电源轨排序组 12899）
  - `val`: 315 个 IC 局部子图，5121 个无源件标签，30969 条候选归属对（共享电源轨排序组 2035）
  - `test`: 290 个 IC 局部子图，4719 个无源件标签，19518 条候选归属对（共享电源轨排序组 1875）
- **零坐标泄漏隔离**：`src/graph_features.py` 仅使用器件大类（9 类）、封装长宽 mm、引脚数、容阻感频 log10 量级、全局/局部网络度、通用电源/地网标记以及 IC 封装本体固有相邻脚耦合关系 `A[3]`，完全不读取任何无源件全局坐标或网络名称字符串。人工复核 50 条弱标注抽检表见 [`reports/label_audit_50.md`](./label_audit_50.md)。

## 3. 未见测试集对比：纯规则基线 vs 轻量稠密 GNN

训练环境：`NVIDIA GeForce RTX 5060 Ti`，模型 `SubcircuitGNN(H=112, L=4)`，总参数量 `663,115`，耗时 `518.9 s`（最佳验证集 epoch `75`）。

### 3.1 综合指标对比（Unseen Test Set）

| 评估指标 | 纯规则基线 (Rule Baseline) | 轻量 GNN (`SubcircuitGNN`) | 提升 (`Δ`) |
| --- | ---: | ---: | ---: |
| **10 分类 Macro-F1** | 0.6705 | **0.7731** | **+0.1026** |
| 10 分类 Weighted-F1 | 0.7661 | **0.8206** | +0.0545 |
| 10 分类 Overall Accuracy | 0.7684 | **0.8288** | +0.0604 |
| **全部候选归属 Top-1** (n=2825) | 0.3274 | **0.3777** | **+0.0503** |
| **共享电源轨退耦 IC 级 Top-1** (n=1801) | 0.3487 | **0.3620** | **+0.0133** |
| **共享电源轨退耦 (IC, Pin) 级 Top-1** (n=1875) | 0.1787 | **0.2421** | **+0.0635** |
| 归属对二分类 ROC-AUC | 0.7098 | **0.7767** | +0.0669 |

### 3.2 10 类子电路角色分项 F1 对比（Unseen Test Set）

| 角色类别 (`role`) | Test 样本数 | 纯规则基线 F1 | 轻量 GNN F1 | 提升 (`Δ`) |
| --- | ---: | ---: | ---: | ---: |
| `hf_decoupling` | 1291 | 0.9175 | **0.9416** | +0.0241 |
| `bulk_decoupling` | 773 | 0.9045 | **0.9543** | +0.0498 |
| `rc_lc_filter_feed` | 100 | 0.0952 | **0.5843** | +0.4890 |
| `diff_pair_leg` | 40 | 0.1263 | **0.5897** | +0.4634 |
| `diff_bridge_cap` | 34 | 0.8475 | **0.7273** | -0.1202 |
| `xtal_load_cap` | 47 | 1.0000 | **0.7287** | -0.2713 |
| `dcdc_power_loop` | 88 | 0.5210 | **0.8603** | +0.3393 |
| `esd_protection` | 38 | 0.9730 | **0.9474** | -0.0256 |
| `pull_bias_series` | 1372 | 0.7397 | **0.8229** | +0.0832 |
| `other` | 936 | 0.5803 | **0.5741** | -0.0062 |

## 4. ONNX Opset 17 导出、`tract-onnx` 算子审计与 CPU 性能

- **产物路径**：`artifacts/subcircuit_gnn.onnx`（`2.557 MB` / `2,681,673 bytes`，opset `17`）
- **ONNX 算子白名单审计（共 14 种标准算子，0 PyG/自定义算子）**：
  `Add, Concat, Constant, Div, Gather, Gemm, MatMul, Mul, ReduceMean, ReduceSum, Sigmoid, Sqrt, Squeeze, Sub`
- **PyTorch vs ONNXRuntime 数值一致性（30 张未见测试子图）**：
  - `role_logits` max abs diff: `7.63e-06`
  - `ownership_logits` max abs diff: `1.05e-05`
  - `graph_embedding` max abs diff: `2.61e-07`
- **单线程 CPU 推理延迟（平均 38.6 节点 / 55.0 候选归属对，200 次迭代）**：
  - Mean = **0.862 ms** | P50 = **0.701 ms** | P95 = **1.690 ms**

## 5. 局部子图拓扑模板库与向量索引（`artifacts/templates.jsonl` + `template_index.npz`）

- 严格仅从 `train + val` 真实开源板子沉淀（0 test 泄漏），总计 **526 条**模板，JSONL + 压缩向量索引合计 **1.442 MB**（< 3 MB）。

| 子电路族 (`family`) | 模板数 | 覆盖独立 Repo 数 | 关键角色真实摆位先验（中位贴脚距 / 径向朝内占比） |
| --- | ---: | ---: | --- |
| `audio_codec` | 46 | 26 | `hf_decoupling`: 2.17mm (37.6% radial-in); `bulk_decoupling`: 3.83mm (34.9% radial-in); `rc_lc_filter_feed`: 4.25mm (30.0% radial-in) |
| `mcu_xtal_decoupling` | 120 | 84 | `hf_decoupling`: 2.65mm (41.2% radial-in); `bulk_decoupling`: 3.04mm (38.7% radial-in); `rc_lc_filter_feed`: 4.92mm (34.9% radial-in) |
| `dcdc_buck_boost` | 120 | 70 | `hf_decoupling`: 2.25mm (14.1% radial-in); `bulk_decoupling`: 3.3mm (11.4% radial-in); `rc_lc_filter_feed`: 4.94mm (7.1% radial-in) |
| `usb_esd_interface` | 120 | 66 | `hf_decoupling`: 2.25mm (25.6% radial-in); `bulk_decoupling`: 3.46mm (21.8% radial-in); `rc_lc_filter_feed`: 3.07mm (28.6% radial-in) |
| `opamp_adc_frontend` | 120 | 49 | `hf_decoupling`: 3.45mm (28.5% radial-in); `bulk_decoupling`: 4.74mm (30.5% radial-in); `rc_lc_filter_feed`: 3.59mm (24.1% radial-in) |

## 6. `CODER` (AK5552) 同构样例端到端 ONNX 推理验证

构造了与 `eda-core` / `M3A-PCB-PLACEMENT-IR.md` 同构的 `CODER` (AK5552, 48-pin QFN) 音频 ADC 测试电路（含 2 组匿名差分输入对 `R21/R22+C_BR1`、`R23/R24+C_BR2`；匿名 RC 供电滤波支路 `$2N45`、`R30/C85/C83/C84`、`$2N44`、`R31/C88/C86/C87`、`$T1/$T2/$2N30`；VCOM 电容 `C94/C95`；MCLK 串阻 `R29` 及上拉 `R37/R38`；并与 `U_MCU` STM32、`U_LDO` 共用 `+3V3` 电源轨）。**全程零无源件坐标、零语义网名提示，仅运行 `artifacts/subcircuit_gnn.onnx` CPU 推理**。

- 局部图规模：`57` 节点、`57` 候选 `(passive, ic, pin)` 归属对
- 单线程 CPU 延迟：**P50 = 0.892 ms**（Mean = 0.935 ms），PyTorch/ORT 误差 `5.48e-06`
- 角色分类命中：**25/27 (92.6%)**；专有/滤波网引脚归属命中：**24/25 (96.0%)**

### 6.1 `CODER` (AK5552) 逐器件 ONNX 推理结果

| 器件 | 期望角色 | ONNX 预测角色 (置信度) | 匹配 | 期望归属 | ONNX Top 归属打分 (`IC.Pin (prob)`) |
| --- | --- | --- | :---: | --- | --- |
| **R21** | `diff_pair_leg` | `pull_bias_series` (0.74) | DIFF | `CODER.3` | `CODER.3(1.00), CODER.4(0.00)` |
| **R22** | `diff_pair_leg` | `diff_pair_leg` (0.50) | OK | `CODER.4` | `CODER.4(1.00), CODER.3(0.04)` |
| **C_BR1** | `diff_bridge_cap` | `diff_bridge_cap` (0.98) | OK | `CODER.3/4` | `CODER.3(0.95), CODER.4(0.87)` |
| **R23** | `diff_pair_leg` | `diff_pair_leg` (0.50) | OK | `CODER.6` | `CODER.6(0.99), CODER.7(0.02)` |
| **R24** | `diff_pair_leg` | `pull_bias_series` (0.74) | DIFF | `CODER.7` | `CODER.7(1.00), CODER.6(0.00)` |
| **C_BR2** | `diff_bridge_cap` | `diff_bridge_cap` (0.98) | OK | `CODER.6/7` | `CODER.7(0.94), CODER.6(0.84)` |
| **R30** | `rc_lc_filter_feed` | `rc_lc_filter_feed` (0.98) | OK | `CODER.2` | `CODER.2 (p=1.00)` |
| **C85** | `hf_decoupling` | `hf_decoupling` (0.99) | OK | `CODER.2` | `CODER.2 (p=0.99)` |
| **C83** | `bulk_decoupling` | `bulk_decoupling` (0.97) | OK | `CODER.2` | `CODER.2 (p=0.97)` |
| **C84** | `bulk_decoupling` | `bulk_decoupling` (0.97) | OK | `CODER.2` | `CODER.2 (p=0.97)` |
| **R31** | `rc_lc_filter_feed` | `rc_lc_filter_feed` (0.98) | OK | `CODER.8` | `CODER.8 (p=1.00)` |
| **C88** | `hf_decoupling` | `hf_decoupling` (0.99) | OK | `CODER.8` | `CODER.8 (p=0.99)` |
| **C86** | `bulk_decoupling` | `bulk_decoupling` (0.97) | OK | `CODER.8` | `CODER.8 (p=0.97)` |
| **C87** | `bulk_decoupling` | `bulk_decoupling` (0.97) | OK | `CODER.8` | `CODER.8 (p=0.97)` |
| **R32** | `rc_lc_filter_feed` | `rc_lc_filter_feed` (0.96) | OK | `CODER.40` | `CODER.40 (p=1.00)` |
| **C89** | `hf_decoupling` | `hf_decoupling` (0.99) | OK | `CODER.40` | `CODER.40 (p=1.00)` |
| **R33** | `rc_lc_filter_feed` | `rc_lc_filter_feed` (0.96) | OK | `CODER.44` | `CODER.44 (p=1.00)` |
| **C90** | `hf_decoupling` | `hf_decoupling` (0.99) | OK | `CODER.44` | `CODER.44 (p=1.00)` |
| **R34** | `rc_lc_filter_feed` | `rc_lc_filter_feed` (0.98) | OK | `CODER.14` | `CODER.14 (p=1.00)` |
| **C96** | `hf_decoupling` | `hf_decoupling` (0.99) | OK | `CODER.14` | `CODER.14 (p=1.00)` |
| **C94** | `hf_decoupling` | `hf_decoupling` (0.99) | OK | `CODER.19` | `CODER.19 (p=1.00)` |
| **C95** | `bulk_decoupling` | `bulk_decoupling` (1.00) | OK | `CODER.19` | `CODER.19 (p=0.95)` |
| **R29** | `pull_bias_series` | `pull_bias_series` (0.99) | OK | `CODER.16` | `CODER.16(0.97), U_MCU.20(0.19)` |
| **R37** | `pull_bias_series` | `pull_bias_series` (1.00) | OK | `CODER.26` | `CODER.26(1.00), U_LDO.5(0.00), U_MCU.1(0.00)` |
| **R38** | `pull_bias_series` | `pull_bias_series` (1.00) | OK | `CODER.27` | `U_MCU.24(0.79), CODER.27(0.63), U_LDO.5(0.00)` |
| **C_DVDD_HF** | `hf_decoupling` | `hf_decoupling` (1.00) | OK | `SHARED(+3V3: CODER/U_MCU)` | `U_MCU.1(0.78), U_MCU.16(0.77), U_MCU.32(0.77)` |
| **C_DVDD_BULK** | `bulk_decoupling` | `bulk_decoupling` (0.91) | OK | `SHARED(+3V3: U_LDO/U_MCU/CODER)` | `U_LDO.5(0.88), U_MCU.16(0.04), U_MCU.32(0.04)` |

### 6.2 `CODER` (AK5552) 局部拓扑模板向量检索 Top-5

| Rank | 模板 ID | 子电路族 | 综合相似度 (GNN Emb / Role Hist) | 参考 IC (Pin/尺寸) | 开源来源 |
| ---: | --- | --- | ---: | --- | --- |
| 1 | `opamp_adc_frontend_0513` | `opamp_adc_frontend` | **0.8950** (0.884 / 0.916) | PMW3901MB-TXQT (29p, 6.071x6.071mm) | `engemil/engemil_pmw3901mb_hardware` (CERN-OHL-W-2.0) |
| 2 | `mcu_xtal_decoupling_0122` | `mcu_xtal_decoupling` | **0.8798** (0.887 / 0.866) | STM32L476RCTx (64p, 12.9x12.9mm) | `nichlock/open-linear-scale` (CERN-OHL-P-2.0) |
| 3 | `mcu_xtal_decoupling_0100` | `mcu_xtal_decoupling` | **0.8794** (0.905 / 0.831) | LAN8720A (25p, 4.43x4.43mm) | `MbFredys/PCB-3-Phase-Energy-Monitor` (CERN-OHL-W-2.0) |
| 4 | `opamp_adc_frontend_0501` | `opamp_adc_frontend` | **0.8690** (0.853 / 0.898) | ADA4510-02 (8p, 6.9x4.9mm) | `drmcnelson/Laboratory-Instrumentation-Amplifier-with-16bit-1MSPS-ADC` (CC-BY-4.0) |
| 5 | `opamp_adc_frontend_0460` | `opamp_adc_frontend` | **0.8687** (0.860 / 0.885) | MCP6001T-I/LT (5p, 2.55x2.2mm) | `olin-electric-motorsports/oem-monorepo` (MIT) |

## 7. 后续接入 `eda-core` (Rust `tract-onnx`) 的接口契约说明

1. `artifacts/subcircuit_gnn.onnx` 输入张量固定为 `node_feats: f32[N, 32]`、`adj: f32[4, N, N]`、`pair_indices: i64[M, 3]`、`pair_feats: f32[M, 16]`，输出 `role_logits: f32[N, 10]`、`ownership_logits: f32[M]`、`graph_embedding: f32[64]`。
2. 全部算子均位于 `tract-onnx` Opset 17 零依赖原生支持集合内（无 `LayerNormalization`、无 PyG 自定义算子），可直接以 `tract_onnx::onnx().model_for_path(...)` 加载。
3. `artifacts/templates.jsonl` 与 `artifacts/template_index.npz` 提供 64 维单位向量与角色直方图，Rust 侧可直接通过点积检索 Top-K 模板，为外围摆件的相对朝向与贴脚距先验提供参考。
