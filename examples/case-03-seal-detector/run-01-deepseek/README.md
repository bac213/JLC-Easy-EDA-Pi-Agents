# Run 01：DeepSeek 实板全流程（低功耗密封检测提示装置）

> **所属用例**：[`case-03-seal-detector`](../)（实战任务集） · **共用提示词**：[`../prompt.md`](../prompt.md) · **状态**：✅ 22 会话跑板完成 + **防篡改审计包（内嵌 `eda-canvas-replay/v2`）、实拍截图、原理图 PDF 与 `.epro2` 工程备份全部齐备**

## 实测概览（核验自 [`audit/eda-audit-bundle-低功耗密封检测提示装置硬件方案设计-2026-12-31T11-25-05.zip`](./audit/eda-audit-bundle-%E4%BD%8E%E5%8A%9F%E8%80%97%E5%AF%86%E5%B0%81%E6%A3%80%E6%B5%8B%E6%8F%90%E7%A4%BA%E8%A3%85%E7%BD%AE%E7%A1%AC%E4%BB%B6%E6%96%B9%E6%A1%88%E8%AE%BE%E8%AE%A1-2026-12-31T11-25-05.zip)）

| 指标 | 实测值 |
|---|---|
| 审计包 ID / 格式 | `aud_20261231112505_b95fce4c`（`eda-audit-bundle/v1`，**`40.39 MiB`**，**`279/279` 文件 `VALID`**，**内嵌 `operations/canvas-replay.json` `eda-canvas-replay/v2`**） |
| 哈希链台账 (`ops-ledger.jsonl`) | **`VALID`**（`1,439` 条记录，`tail=767e019cf771bf4a53803d494abf946b7b5d27b3ec9ccc6b731f66da38e05206`） |
| 跨版本重放剧本 (`embedded_v2`) | `preflight`: `pages=5, modules=5, sandbox_overrides=8, pcb_constraints=true` · `beauty=167` 镜 · `director_drama=319` 条 · `replay-plan=946/946` |
| 基准环境 | `v0.3.2-rc.4`（commit `5e2f445`，`win32/x64`；启用 `v33` Harness：`windowFreeze` / `earlyCompact=0.5` / `constraintLedger`） |
| 模型阵容 | `minimax-cn-coding-plan/DeepSeek-Flash`（SCH/局部）+ `opencode-go/deepseek-v4.1-flash`（PCB/返工/终审/丝印）+ **`minimax-cn-coding-plan/MiniMax-M4`（`pcb_floorplan` Advisor 顾问，`44` 次评审）** |
| 会话 / 轮次 / 总时长 | **`22` 个会话** / **`2,029` 轮** / `723m40s`（含 3 次热区返工 `rework_U1` / `rework_T4_nfc` / `rework_gnd_cluster`） |
| Token 总消耗 / 缓存命中 | **`615,723,898`**（**缓存命中 `97.7%`** · 输出 `5.7M`；另含 Advisor **`44` 次评审 / `11.57M` tok**） |
| 费用说明 | 控制台已计价 **`\$5.72`**（精确 `\$5.7210`，仅含 `opencode-go` 按量部分；`minimax-cn-coding-plan` 走订阅未计入） |
| 工具调用 / 成功率 | `2,473` 次 / **`93.4%`**（硬错 `153` · 软败 `10`；Top 报错 `eda_pcb_tool_run: 111`） |
| 推理收敛 / 异常 | **`92.8%`**（报错轮 `138` · 中断 `9` · 32k 熔断 `3` · 压缩 `8` · 均 `21s`/轮） |
| 导出内置校验摘要 | **`sch_drc: PASS` · `sch_audit: PASS` · `pcb_dfm: PASS`** · `pcb_sim: FAIL`（如实留档） |
| 实机 PCB 闸门（`copper_revision=204`, `silk_revision=8`） | **`ratlines: PASS (0)` · `detailed_drc: PASS (0 错 / 0 警)` · `dfm_electrical: PASS (0b / 17w)` · `dfm_silkscreen: PASS (0b / 0w / 10i)`** · `simulate: FAIL (3b / 5w)` |
| 制造导出记录 | `Gerber_PCB1_2026-12-31.zip` · `Export_BOM.csv` · `Pick_Place`（记录于 `copper_revision=170`） |

### 按模型统计（核验自 [`assets/audit-panel-seal-ds.png`](./assets/audit-panel-seal-ds.png)）
| 模型 | 轮次 | Token | 缓存命中 | 均耗 | 错 / 断 | 费用 |
|---|---:|---:|---:|---:|---:|---:|
| `opencode-go/deepseek-v4.1-flash`（90%） | `1,451` | `551.5M` | **`98.1%`** | `22s` | `127 / 8` | `\$5.72` |
| `minimax-cn-coding-plan/DeepSeek-Flash`（10%） | `578` | `64.2M` | `94.2%` | `19s` | `11 / 1` | `\$0.00`* |

> `*` `minimax-cn-coding-plan` 走订阅未计入 API 计价；另 `pcb_floorplan` 绑定 `MiniMax-M4` Advisor 共触发 `44` 次顾问评审（`11.57M` tok）。

### 按 Agent 角色统计（核验自 [`assets/audit-panel-seal-ds.png`](./assets/audit-panel-seal-ds.png)）
| 角色 | 会话 / 轮次 | Token | 工具成功率（调用） | 熔断 / 中断 | 费用 |
|---|---:|---:|---:|---:|---:|
| `pcb_floorplan`（PCB 编排） | `1 / 1,104` | `495.9M` | `91.4%`（`1,218`） | `1 / 6` | `\$4.57` |
| `pcb_review`（PCB 终审） | `1 / 181` | `40.5M` | `97.7%`（`217`） | `0 / 0` | `\$0.38` |
| `script`（SCH 脚本） | `6 / 270` | `25.9M` | `91.1%`（`327`） | `0 / 1` | `\$0.00` |
| `selection`（选型） | `5 / 148` | `19.1M` | `97.7%`（`308`） | `0 / 0` | `\$0.00` |
| `pcb_layout`（PCB 局部/热区返工） | `6 / 194` | `17.9M` | `93.8%`（`209`） | `2 / 2` | `\$0.63` |
| `orchestrator`（SCH 编排） | `1 / 56` | `7.9M` | **`100.0%`**（`63`） | `0 / 0` | `\$0.00` |
| `audit`（SCH 终审） | `1 / 33` | `4.5M` | `95.5%`（`66`） | `0 / 0` | `\$0.00` |
| `pcb_silkscreen`（PCB 丝印） | `1 / 43` | `4.0M` | **`98.5%`**（`65`） | `0 / 0` | `\$0.13` |

> **`pcb_silkscreen` 跨案例演进**：`69.6%`（Case 02 Run 01）→ `92.0%`（Case 02 Run 02）→ **`98.5%`**（Case 03 Run 01）。

## 实拍亮点与诚实瑕疵记录
- **亮点**：
  - 真实生成 **13.56MHz 多匝圆角矩形平面螺旋 NFC 线圈（`coil.planar_spiral`）+ 全层斜网格禁铺铜区**（`NFC_ANT1`/`NFC_ANT2`）；
  - 双供电方案兼容：**正面 `J1`（2×AAA 串联 `3.0V / 2.4V NiMH`）+ 背面 `J2` 纽扣电池座（丝印明示「勿与 J2 同装」）**；
  - `J4` 2.4G 射频预留（DNP）、`BZ1` 压电蜂鸣器、`STM32L010F4P6`（`1.8–3.6V / Stop 0.34µA`）、`4.7kΩ` I2C 上拉 + DNP 调试位、`[DNP] 32.768kHz LSE`、`TP1–TP10` 测试点齐备。
- **诚实记录**：
  - `pcb_sim: FAIL (3b / 5w)`（后仿真告警未涂绿，留待复盘）；
  - 画面中 `U4`/`R13` 附近底层圆环丝印视觉略拥挤，`NFC 13.56MHz 线圈区` 说明文字叠加在禁铺铜斜网格上（不影响电气）。

## 已归档文件 & 待补目录
- [`assets/pcb-2d-nfc-coil.jpg`](./assets/pcb-2d-nfc-coil.jpg) — PCB 2D 实拍（NFC 平面螺旋线圈 + 全层禁铺铜网格 + 正反双供电座 + 2.4G 预留 + `BZ1`）
- [`assets/sch-p2-mcu-stm32l010.png`](./assets/sch-p2-mcu-stm32l010.png) — 原理图 P2（`STM32L010F4P6` + `VDD/VDDA` 去耦 + `4.7k` I2C 上拉 + `[DNP] LSE` + `SWD`）
- [`assets/audit-panel-seal-ds.png`](./assets/audit-panel-seal-ds.png) — 控制台「项目审计与运行数据」面板实拍（`22` 会话 / `615.7M` / `97.7%` 缓存）
- [`assets/SCH_Schematic1_2026-12-31.pdf`](./assets/SCH_Schematic1_2026-12-31.pdf) — 原理图导出 PDF（`298.2 KiB` / `305,385` B）
- [`audit/eda-audit-bundle-低功耗密封检测提示装置硬件方案设计-2026-12-31T11-25-05.zip`](./audit/eda-audit-bundle-%E4%BD%8E%E5%8A%9F%E8%80%97%E5%AF%86%E5%B0%81%E6%A3%80%E6%B5%8B%E6%8F%90%E7%A4%BA%E8%A3%85%E7%BD%AE%E7%A1%AC%E4%BB%B6%E6%96%B9%E6%A1%88%E8%AE%BE%E8%AE%A1-2026-12-31T11-25-05.zip) — 防篡改审计包（`40.39 MiB`，已排除数据手册 PDF）
- [`project/ProPrj_低功耗密封检测提示装置硬件方案设计_2026-12-31.epro2`](./project/ProPrj_%E4%BD%8E%E5%8A%9F%E8%80%97%E5%AF%86%E5%B0%81%E6%A3%80%E6%B5%8B%E6%8F%90%E7%A4%BA%E8%A3%85%E7%BD%AE%E7%A1%AC%E4%BB%B6%E6%96%B9%E6%A1%88%E8%AE%BE%E8%AE%A1_2026-12-31.epro2) — 嘉立创 EDA 专业版工程备份（`424.6 KiB` / `434,754` B）

```bash
# 本地校验哈希链与内嵌 eda-canvas-replay/v2 剧本
bun run audit:bundle verify examples/case-03-seal-detector/run-01-deepseek/audit/eda-audit-bundle-低功耗密封检测提示装置硬件方案设计-2026-12-31T11-25-05.zip
bun run audit:bundle compile-replay examples/case-03-seal-detector/run-01-deepseek/audit/eda-audit-bundle-低功耗密封检测提示装置硬件方案设计-2026-12-31T11-25-05.zip
```
