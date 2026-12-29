# Run 01：DeepSeek 基线（`555灯_DS`）

> **所属用例**：[`case-02-breath-555`](../)（模型兼容测试） · **共用提示词**：[`../prompt.md`](../prompt.md)

## 实测概览（核验自 [`audit/eda-audit-bundle-555灯_DS-2026-12-29T16-20-33.zip`](./audit/eda-audit-bundle-555灯_DS-2026-12-29T16-20-33.zip)）

| 指标 | 实测值 |
|---|---|
| 审计包 ID / 格式 | `aud_20261229162033_ec613133`（`eda-audit-bundle/v1`，`24.13 MiB`，**`198/198` 文件校验 `VALID`**） |
| 哈希链台账 (`ops-ledger.jsonl`) | **`VALID`**（`603` 条记录，`tail=8d4f0dff50304c33c3bf3834f7afc84a52a45011372af265dc207a75da889a9c`） |
| 基准环境 | `v0.3.2-rc.3`（commit `242f51d`，`win32/x64`；本轮暴露的 `v28`/`v29` 问题**已在本快照中修复**） |
| 模型组合 | `minimax-cn-coding-plan/DeepSeek-Flash`（主力）+ `opencode-go/deepseek-v4.1-flash`（初始编排 `7` 轮） |
| 会话 / 轮次 / 总时长 | `10` 会话 / `603` 轮 / `174m34s` |
| Token 总消耗 / 缓存命中 | **`130,212,144`**（**缓存命中 `97.5%`**） |
| 费用说明 | 控制台显示 **`\$0.0102`**（仅含 `opencode-go` 7 轮 API 计价；主力走 **Coding Plan 订阅**，单价配置为 `0`，非 API 实付） |
| 工具调用 / 成功率 | `838` 次 / **`91.5%`**（硬错 `68` · 软败 `3`） |
| 推理收敛 / 异常 | **`98.7%`**（报错 `6` · 中断 `2` · **32k 熔断 `0`** · 均 `17s`/轮） |
| 导出内置校验摘要 | `sch_audit: PASS` · `pcb_dfm: PASS` · `pcb_sim: PASS` · `sch_drc: FAIL`（如实记录，待补最终官方 DRC 截图复核） |

### 按 Agent 角色统计（核验自最终审计面板 [`assets/audit-panel-555-ds.png`](./assets/audit-panel-555-ds.png)）
| 角色 | 会话 / 轮次 | Token | 工具成功率（调用） | 熔断 / 中断 | 费用 |
|---|---|---|---|---|---|
| `pcb_floorplan`（PCB 编排） | `1 / 253` | `90.7M` | `92.9%`（`336`） | `0 / 1` | `\$0.00` |
| `script`（SCH 脚本） | `2 / 115` | `11.5M` | `94.0%`（`133`） | `0 / 0` | `\$0.00` |
| `pcb_silkscreen`（PCB 丝印） | `1 / 70` | `11.2M` | `69.6%`（`102`） | `0 / 0` | `\$0.00` |
| `selection`（选型） | `2 / 68` | `8.0M` | `99.2%`（`120`） | `0 / 0` | `\$0.00` |
| `pcb_review`（PCB 终审） | `1 / 53` | `5.9M` | `98.6%`（`69`） | `0 / 0` | `\$0.00` |
| `orchestrator`（SCH 编排） | `2 / 30` | `1.9M` | `100.0%`（`40`） | `0 / 1` | `\$0.01` |
| `audit`（SCH 终审） | `1 / 14` | `1.0M` | `84.2%`（`38`） | `0 / 0` | `\$0.00` |

> 模型明细：`minimax-cn-coding-plan/DeepSeek-Flash` `596` 轮 / `130.1M` / 缓存 `97.5%` / 错断 `6/1` / `\$0.00`（Coding Plan）；`opencode-go/deepseek-v4.1-flash` `7` 轮 / `151.4k` / 缓存 `73.9%` / 错断 `0/1` / `\$0.01`（精确 `\$0.0102`）。

### 按站报错锚点（实测改进依据）
- Top 报错工具：`eda_pcb_tool_run`（`40` 硬错，多集中在丝印微调期）、`eda_sch_place`（`8` 硬错）、`eda_pcb_patch`（`5` 硬错）、`read`（`5` 硬错）。
- 新增角色 `pcb_silkscreen`（丝印）在本轮暴露了工具调用磨合空间（最终 `70` 轮 / `69.6%`，前期半途截图为 `54` 轮 / `62.2%`），为后续丝印优化提供真实基准。

## 遇坑与本快照已修复的 Bug（`v28` / `v29`）
> 以下问题在 `555灯_DS`（运行于 `v0.3.2-rc.3` / `242f51d`）实测期间暴露或顺带排查，**均已在本仓库当前快照（`v28`/`v29`）完成修复并附回归测试**；原始 Run 01 审计包与截图仍保留当时真实记录（未事后涂改）。

- **丝印实机落地与 `pcb_silkscreen` 磨合（`eda_pcb_tool_run` `40` 硬错 / 最终 `69.6%`）**：
  - `v29` 修复 Layer 3 丝印折线混入板框读取、`findPrimitives` 过期 bbox（回退 `getPrimitivesBBox`）；
  - 修复 EasyEDA Pro 反色文字 10 倍膨胀异常（`create`/`modify` 自动标定并在硬钳位时告警）；
  - 修复 `undoCheckpoint` 在场景抓取抛错时无法回滚的问题；
  - 修复 `dateText="auto"` 固定落成旧日期的问题（`555灯_DS` 丝印显示 **`V1.0 2026-08`**，现改为真实本机 `YYYY-MM`），并补齐预览图中 CJK 与已有丝印图形渲染；
  - `v28` 补齐 `pcb_silkscreen` 铜皮不可变隔离、RBAC 权限切分、SVG 转矢量/彩印丝印、`silk.auto_designators`、`silk.auto_annotations` 与 `electrical`/`silkscreen` 分域 JLC-DFM 检查。
- **安装孔与非 BOM 挖槽避让（画面 `Q2`/`R14` 贴近 `MH2`）**：
  - `v29` 让丝印沙箱采集、避让、告警并渲染非 BOM 安装孔（如 `MH2`/`MH3`）及板内挖槽，避免丝印贴近孔圈。
- **PCB 评审契约与防轮询闸门（`pcbReviewContract`）**：
  - `v29` 引入双轨版本号（`copper_revision` / `silk_revision`）与硬性 Gates 1–6（`land_placement` `staged_id` 校验、`electrical_signoff` 四门齐备后才放行 `pcb_silkscreen`、双轨导出校验、`pcb_review` 专属 RBAC）；
  - 无损结构化回调（不再截断缺陷坐标/ID），并增加 Gate 6 连续轮询节流与对 `pcb_floorplan` 隐藏 SCH `plan_tasks`。
- **布线与过孔硬约束（DFM / Rust `ROUTE3D`）**：
  - `v28` 新增 **过孔避让通孔/槽孔/安装孔（含同网）**（DFM `#106` + `ROUTE3D` + 自动 45°/贝塞尔平滑走线）与 **严禁盘中线（2-pin SMD 焊盘间穿线）**（DFM `#105` + `ROUTE3D` + 微操校验）；
  - 内置 `via.add` 与 `via.stitch_gnd` 工具（支持自动推离与孤岛 GND 缝合，对 `pcb_silkscreen` RBAC 拦截）。
- **原理图跨模块飞线与布局美观度（`eda_sch_place` `8` 硬错相关）**：
  - `v28` 硬阻断跨逻辑模块物理飞线、修正垂直功耗电阻与串联 LED 朝向、将 `DW01 + 8205A` 聚为同块并将 TVS `D3` 锚定到 Type-C `J1`；
  - 向上引脚连接器 GND 走向下正立钩形线，并将 `555 + MOSFET + 6-LED` 总线阵列拆为 2 个高内聚子块（`deferred_nets=0`）。
- **工具 Schema、搜料超时与 `cotGuard` 兼容性**：
  - `v28` 剔除 `eda-tools` Schema 中的 Draft-7 tuple `items`/`additionalItems`（兼容 MiniMax `400`/`2013` 报错）；
  - 修复 `cotGuard` 在非 prefill 重试仍返回 `400` 时污染 `runtime_400_downgrade` 缓存的问题；
  - `searchParts` 支持显式 `inspect_eda_lib: false`、向量检索增加 `embedBudgetMs` 优雅降级、`/api/parts/query` 复用首轮 `vecRefs`，并将 `query_parts_catalog` 超时对齐到 `45000ms`。

## 4 个隐含工程考题验收（核验自实拍截图）
- [x] **555 供电下限**：避开 `4.5V` 起步的老版 `NE555`，正确选用 **CMOS `LMC555CMX/NOPB`**（`U3`），标注周期 `T=0.693(RA+2RB)C=3.34s`（`R9 2.2k` / `R10 240k` / `C6 10µF`）。
- [x] **USB-C C-to-C 兼容**：`TYPE-C 16PIN`（`J1`）的 `CC1` / `CC2` **各独立一颗 `5.1kΩ` 下拉 (`R1`, `R2`)**，并加 `PTVS5V0Z1BKY` ESD TVS (`D3`)。
- [x] **平滑呼吸 ≠ 方波闪烁**：搭出 **`RC 包络滤波`（`R11 18k` + `C8/C9 22µF` + `R12 1k` + `R13 100k`，`τ≈0.67s`）+ `AO3400A` NMOS 低边缓冲（`R14 4.7Ω`）**，驱动 6 路独立 `120Ω` 限流的红色 `NCD0805R1` LED。
- [x] **环形排布与充电保护**：6 颗 LED（`D4`~`D9`）呈**正六边形斜角旋转环形排布**，中央丝印 `555`；`TP4057-42` 配 `R3=4.02kΩ`（≈`249mA`）+ `DW01A` + `FS8205A` 保护 + `PH2.0-2P`（`J2`）+ `MS-1290N` 电源开关（`SW1`），Type-C / 开关 / 电池座全部靠底边。

## 诚实记录：原始 Run 01 画面小瑕疵
- PCB 丝印 `V1.0 2026-08` 日期写成 `2026-08`（实际跑于 `2026-12`；**已在本快照 `v29` `dateText="auto"` 修复**）；
- 右上角 `Q2` / `R14` 丝印略微贴近 `MH2` 安装孔圈边（**已在本快照 `v29` 非 BOM 安装孔避让与告警修复**）；
- 导出快照内置校验 `sch_drc: FAIL`，待补充官方 DRC 截图复核（原 `.epro2` 工程已随本目录留档）。

## 实拍与附件
- [`assets/audit-panel-555-ds.png`](./assets/audit-panel-555-ds.png) — 控制台「项目审计与运行数据」最终面板实拍（`10` 会话 / `130.2M` / 按模型与按角色统计）
- [`assets/屏幕截图 2026-12-30 001911.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20001911.png) — PCB 2D 实拍（6 颗 LED 环形斜角排布 + 双层铺铜 + 中文丝印提示）
- [`assets/屏幕截图 2026-12-30 002236.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20002236.png) — 原理图 P2（`LMC555` + RC 包络 + `AO3400A` 低边驱动 + 6 路红色 LED）
- [`assets/屏幕截图 2026-12-30 002258.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20002258.png) — 原理图 P1（Type-C 16P 双 `5.1kΩ` + `TP4057` `249mA` + `DW01A+8205A` 保护）
- [`audit/eda-audit-bundle-555灯_DS-2026-12-29T16-20-33.zip`](./audit/eda-audit-bundle-555灯_DS-2026-12-29T16-20-33.zip) — 防篡改审计包（已排除数据手册 PDF）
- [`project/ProPrj_555灯_DS_2026-12-30.epro2`](./project/ProPrj_555%E7%81%AF_DS_2026-12-30.epro2) — 嘉立创 EDA 专业版工程备份（`189.5 KiB` / `194,005` B）

```bash
# 本地校验哈希链与完整性
bun run audit:bundle verify examples/case-02-breath-555/run-01-deepseek/audit/eda-audit-bundle-555灯_DS-2026-12-29T16-20-33.zip
bun run audit:bundle inspect examples/case-02-breath-555/run-01-deepseek/audit/eda-audit-bundle-555灯_DS-2026-12-29T16-20-33.zip
```
