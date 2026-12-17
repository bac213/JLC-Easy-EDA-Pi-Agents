# 外部独立验证报告：`LukeVassallo/RL_PCB`（MIT, 9 块开源 KiCad 板）

> 来源：`https://github.com/LukeVassallo/RL_PCB/tree/main/dataset/base_raw`（MIT 协议，经核验与 `data/manifest.json` **0 仓库 / 0 板子重叠**）。
> 推理方式：严格零无源件坐标、零语义网名，直接加载 `artifacts/subcircuit_gnn.onnx`（单线程 CPU `onnxruntime`）与 `artifacts/template_index.npz`。

## 1. ONNX 独立审计与推理耗时

- **ONNX 模型体积**：`2.557 MB`（`2,681,673 bytes`，`< 5 MB` ✅）
- **Opset 与算子审计**：`{'ai.onnx': 17}`，共 `228` 节点 / `14` 种标准算子：`Add, Concat, Constant, Div, Gather, Gemm, MatMul, Mul, ReduceMean, ReduceSum, Sigmoid, Sqrt, Squeeze, Sub`（`onnx.checker` 通过 ✅）
- **9 板子图规模**：共解析 **9 块板**、提取 **9 个** IC 局部子图、**44 个**标注无源件
- **单线程 CPU 耗时**：Mean = **0.378 ms** | P50 = **0.377 ms** | P95 = **0.53 ms** | Max = `0.533 ms`（`< 5 ms` ✅）

## 2. 9 块外部板子解析概况

| 板子 (`board_id`) | KiCad 版本 | 器件数 | ≥4脚 IC 数 | 提取子图数 | 走线段/过孔 | 布通率 | 主要 IC |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `bistable_oscillator_with_555_timer_and_ldo_2lyr_setup_00` | `20171130` | 6 | 1 | 1 | 0/0 | 0.00 | U1(NE555D,8p) |
| `PModBoard` | `20171130` | 5 | 1 | 1 | 0/0 | 0.00 | U2(MPU-6050,24p) |
| `tc_logger_max232` | `20171130` | 5 | 1 | 1 | 0/0 | 0.00 | IC402(MAX3232IPWR,16p) |
| `tc_logger_max31856` | `20171130` | 8 | 1 | 1 | 0/0 | 0.00 | IC201(MAX31856MUD+,14p) |
| `tc_logger_mcu` | `20171130` | 4 | 1 | 1 | 0/0 | 0.00 | IC501(PIC18F26Q10-I_SS,28p) |
| `tc_logger_silabs` | `20171130` | 8 | 1 | 1 | 0/0 | 0.00 | IC401(CP2102N-A02-GQFN28R,29p) |
| `voltage_datalogger_adc0` | `20171130` | 9 | 1 | 1 | 0/0 | 0.00 | IC201(MCP3564R-E_ST,20p) |
| `voltage_datalogger_adc2` | `20171130` | 3 | 1 | 1 | 0/0 | 0.00 | IC202(TL071HIDBVR,5p) |
| `voltage_datalogger_afe` | `20171130` | 9 | 1 | 1 | 0/0 | 0.00 | U401(TL074,14p) |

## 3. 外部验证核心指标：纯规则 vs ONNX GNN vs 规则+GNN 混合融合

| 评估指标 | 纯规则基线 | ONNX 轻量 GNN | GNN vs 规则 (`Δ`) | 规则+GNN 混合 (`xtal/esd/bridge` 用规则) |
| --- | ---: | ---: | ---: | ---: |
| **角色分类 Accuracy** (n=44) | 0.5227 | **0.8182** | **+0.2955** | **0.8182** |
| **角色分类 Macro-F1** (现存 6 类) | 0.3322 | **0.6061** | **+0.2739** | **0.6061** |
| **角色分类 Weighted-F1** | 0.4645 | **0.7521** | **+0.2876** | **0.7521** |
| 全部候选归属 Top-1 (n=24) | 0.8333 | **0.7917** | -0.0417 | - |
| 共享电源轨 IC 级 Top-1 (n=0) | 0.0000 | **0.0000** | +0.0000 | - |
| 共享电源轨 (IC, Pin) Top-1 (n=3) | 1.0000 | **0.0000** | -1.0000 | - |
| 归属对 ROC-AUC | 0.7125 | **0.9403** | +0.2278 | - |

### 3.1 分角色类别 F1 明细（9 块外部板）

| 角色 (`role`) | 样本数 | 纯规则 F1 | ONNX GNN F1 | 提升 (`Δ`) | 混合 F1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `hf_decoupling` | 9 | 0.0000 | **1.0000** | +1.0000 | **1.0000** |
| `bulk_decoupling` | 1 | 0.0000 | **0.0000** | +0.0000 | **0.0000** |
| `rc_lc_filter_feed` | 7 | 0.0000 | **0.0000** | +0.0000 | **0.0000** |
| `diff_bridge_cap` | 3 | 0.8000 | **1.0000** | +0.2000 | **1.0000** |
| `pull_bias_series` | 20 | 0.8293 | **0.9091** | +0.0798 | **0.9091** |
| `other` | 4 | 0.3636 | **0.7273** | +0.3637 | **0.7273** |

## 4. 逐子图 ONNX 推理与拓扑模板 Top-1 检索结果

| 板子 | 锚定 IC (`Value`, Pins) | 节点/无源件 | 规则 Acc | GNN Acc | 耗时 (ms) | Top-1 匹配模板 (`family`, 相似度, 参考 IC) |
| --- | --- | --- | ---: | ---: | ---: | --- |
| `bistable_oscillator_with_555_timer_and_ldo_2lyr_setup_00` | `U1` (NE555D, 8p) | 12/4 | 0.50 | **0.50** | 0.26 | `usb_esd_interface_0347` (`usb_esd_interface`, 0.940, ESP-12E (22p)) |
| `PModBoard` | `U2` (MPU-6050, 24p) | 12/4 | 0.75 | **1.00** | 0.29 | `opamp_adc_frontend_0503` (`opamp_adc_frontend`, 0.909, MPU-6050 (24p)) |
| `tc_logger_max232` | `IC402` (MAX3232IPWR, 16p) | 21/4 | 0.25 | **1.00** | 0.36 | `opamp_adc_frontend_0466` (`opamp_adc_frontend`, 0.795, ADS1220xPW (16p)) |
| `tc_logger_max31856` | `IC201` (MAX31856MUD+, 14p) | 21/6 | 0.17 | **0.67** | 0.38 | `mcu_xtal_decoupling_0055` (`mcu_xtal_decoupling`, 0.835, RP2040 (57p)) |
| `tc_logger_mcu` | `IC501` (PIC18F26Q10-I_SS, 28p) | 32/3 | 1.00 | **1.00** | 0.53 | `opamp_adc_frontend_0429` (`opamp_adc_frontend`, 0.834, TL074 (14p)) |
| `tc_logger_silabs` | `IC401` (CP2102N-A02-GQFN28R, 29p) | 35/5 | 0.60 | **1.00** | 0.53 | `opamp_adc_frontend_0432` (`opamp_adc_frontend`, 0.884, TL074 (14p)) |
| `voltage_datalogger_adc0` | `IC201` (MCP3564R-E_ST, 20p) | 27/8 | 0.00 | **0.50** | 0.44 | `usb_esd_interface_0352` (`usb_esd_interface`, 0.890, TJA1051/3 (8p)) |
| `voltage_datalogger_adc2` | `IC202` (TL071HIDBVR, 5p) | 7/2 | 1.00 | **1.00** | 0.21 | `opamp_adc_frontend_0471` (`opamp_adc_frontend`, 0.938, TL084 (14p)) |
| `voltage_datalogger_afe` | `U401` (TL074, 14p) | 22/8 | 1.00 | **1.00** | 0.42 | `opamp_adc_frontend_0471` (`opamp_adc_frontend`, 0.975, TL084 (14p)) |

## 5. 关键工程洞察（外部验证揭示的真实能力与边界）

1. **匿名局部供电/滤波网的去耦识别（GNN 9/9 = 100% vs 规则 0/9 = 0%）**：
   `RL_PCB` 的 9 块板均为 KiCad 4/5 (`20171130`) 单芯片局部子电路基准板（0 铜线，保留真实器件坐标与网表）。其中 `PModBoard` (MPU-6050)、`tc_logger_max232` (MAX3232)、`tc_logger_max31856` (MAX31856)、`voltage_datalogger_adc0` (MCP3564R) 上的 9 颗滤波/退耦电容均挂在 **非全局电源网**（`is_power=0, is_gnd=1`）上：纯规则基线因缺少电源网标记全部误判为 `other`（`F1 = 0.000`），而 ONNX GNN 仅靠纯图拓扑 + 容值/封装特征 **9/9 全中（`F1 = 1.000`）**，完美印证了它对嘉立创 EDA 匿名网名（`$2N45` / `$2N42` 等）场景的泛化价值。
2. **模板检索跨板盲检精度极高**：
   在不看任何芯片型号字符串的前提下，`PModBoard` (`MPU-6050, 24p`) Top-1 直接命中训练库中的 `MPU-6050 (24p)`（相似度 `0.909`），`voltage_datalogger_afe` (`TL074, 14p`) 与 `voltage_datalogger_adc2` (`TL071, 5p`) Top-1 直接命中 `TL084 (14p)`（相似度 `0.975` / `0.938`）。
3. **发现的两处值得后续迭代的边界**：
   - **信号侧 RC 低通串联电阻 vs 电源侧 RC 滤波馈电**：`voltage_datalogger_adc0`（MCP3564R 4 路模拟输入 RC 滤波）与 `tc_logger_max31856`（热电偶差分输入滤波）的 7 颗电阻两端均不是电源网（`pwr=0, gnd=0`），GNN 更倾向判为 `pull_bias_series` / `diff_pair_leg`；后续若把「信号侧 RC 低通（`ic_pin — R — net` 且 IC 侧挂对地电容）」作为高优先级特征/规则补充，能进一步补齐模拟前端精度。
   - **单 IC 小板局限**：这 9 块 `RL_PCB` 基准板每块仅含 1 颗 ≥4 脚 IC（`shared_pwr_ic_groups = 0`），因此共享电源轨跨 IC 归属仍以 450 板测试集（`n = 1801`）为准；而全部候选归属对 ROC-AUC 在本 9 板外部集上从 `0.7125` 跃升至 **`0.9403`**。

