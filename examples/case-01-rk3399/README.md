# Case 01：NanoPi NEO4（RK3399）22 页原理图复刻压测

> **状态**：✅ 原理图压测完成并附防篡改审计包（仅原理图阶段，未进入 PCB 交接） · **赛事话题**：#嘉立创EDA AI生态热身赛

## 案例概览
- **目标**：拿 **22 页 RK3399 SoC 主板级参考原理图**（NanoPi NEO4，26 模块 / 26 张原理图页 / `493` 器件 / `517` 网络）做深水区极限压测，验证 **无损串行工作流上下文卸载**（57 个独立子会话）、`cotGuard` 保护与 `opsLedger` 哈希链审计包。
- **原始输入**：见 [`prompt.md`](./prompt.md)（仅记录提示词与复现方式，**不含第三方原始参考 PDF**）。
- **本轮展示亮点**：
  - 全部 `26` 个模块完成选型/验算/原理图施工（含修 Bug 后针对 `T2-pmic-rk808d` 页面的返工重画）；
  - 全工程 `eda_drc_check` **`0` 致命错误 / `0` 错误**（`120` 警告 · 截图显示 `15` 信息 / 日志尾记 `13` 信息，详见 [`audit/schDrcLog_2026-12-29.txt`](./audit/schDrcLog_2026-12-29.txt)）；
  - **57 个独立子会话** 实现 **`95.6%` 缓存命中率**，全程仅靠 **两个轻量级 Flash 模型**（`deepseek-v4.1-flash` + `mistral-5-flash`）扛下，450.9M Token 总消耗按 **API 等效计价** 仅 **`\$11.90`**（含初跑 + 返工累计，折合每页复杂主板级原理图不到 `\$0.46`；走常规订阅 Plan 实际成本大约只有该价格的 **`~15%` 甚至更低**）。
- **参考来源与版权提示**：任务参考了 FriendlyElec（友善电子）[NanoPi NEO4 Wiki](https://wiki.friendlyelec.com/wiki/index.php/NanoPi_NEO4) 公开提供的 `NanoPi-NEO4-1808-Schematic.pdf`（22 页）。因原厂 PDF 属版权文档、非开源硬件许可，本仓库**不应公开再分发**原参考 PDF，仅保留链接说明及本项目 AI 生成的原理图导出 PDF、工程备份与脱敏审计包。

## 实测运行记录（核验自 [`audit/eda-audit-bundle-RK3399-2026-12-29T01-46-11.zip`](./audit/eda-audit-bundle-RK3399-2026-12-29T01-46-11.zip)）

| 指标 | 实测值 |
|---|---|
| 审计包 ID / 格式 | `aud_20261229014611_367775e5`（`eda-audit-bundle/v1`，**`441/441` 文件校验 `VALID`**） |
| 哈希链台账 (`ops-ledger.jsonl`) | **`VALID`**（`2,412` 条记录，`tail=5d244de00356db6a...`） |
| 导出时间 / 基准版本 | `2026-12-29T01:46:11.800Z` · 运行于 **`v0.3.2-rc.2` → `v0.3.2-rc.3` 中间开发版**（commit `f31217f`，`win32/x64`；压测暴露的 `v23`~`v26` Bug 已在 `v0.3.2-rc.3` 修复） |
| 会话数 / 轮次 / 总时长 | **`57` 个独立子会话** / `3,082` 轮（均 `10s`/轮） / `531m57s`（**含初跑 + 返工累计**） |
| 模型组合（按站分配，均为轻量 Flash） | `opencode-go/deepseek-v4.1-flash`（轻量 Flash，`1,364` 轮 · `221.8M` · 缓存 `95.7%` · `\$3.56`）<br/>`mistral/mistral-5-flash`（轻量 Flash，`1,718` 轮 · `229.1M` · 缓存 `95.4%` · `\$8.34`） |
| Token 总消耗 / 输出 / 缓存命中 | **`450,863,345`**（输出 `3.7M` / **缓存命中 `95.6%`**） |
| API 等效费用 | **`\$11.90`**（精确值 `\$11.8961`，按 **API 按量计价** 折算；常规订阅 Plan 实际开销通常约为该价格的 **`~15%` 甚至更低**） |
| 工具调用 / 成功率 | **`3,805` 次** / **`94.5%`**（硬错 `210` · 软败 `0`） |
| 推理收敛率 / 异常 | **`97.5%`**（报错 `71` · 中断 `7` · 32k 熔断 `0`） |
| 原理图规模与官方 DRC | `26` 页 / `493` 器件（`10` DNP）/ `517` 网络 / **`0` 致命错误 · `0` 错误**（`120` 警告 · `15` 信息） |

### 按 Agent 角色统计（来自控制台审计面板）
| 角色 | 会话 / 轮次 | Token | 工具成功率 | 熔断 / 中断 | 费用 |
|---|---|---|---|---|---|
| `script`（画图） | `29 / 1,718` | `229.1M` | `92.6%`（`2,081`） | `0 / 4` | `\$8.34` |
| `selection`（选型） | `26 / 1,079` | `128.5M` | `96.8%`（`1,489`） | `0 / 2` | `\$2.69` |
| `orchestrator`（编排） | `1 / 224` | `80.5M` | `98.8%`（`167`） | `0 / 1` | `\$0.70` |
| `audit`（终审） | `1 / 61` | `12.8M` | `89.7%`（`68`） | `0 / 0` | `\$0.16` |

## 诚实记录：已知遗留与本轮顺带修掉的 Bug
- **已暴露并在 `v0.3.2-rc.3` 修复的原理图引擎回归**：`v23-sch-text-anchors`、`v24-sch-short-flag-and-rk3399-fixes`、`v25-sch-ldo-staircase-sandbox-hydration-and-zone2`、`v26-sch-tidy-modify-cmdkey-resilience`；并新增挂机自动兜底（`ask-user-afk`）与附件上传功能。
- **诚实遗留项（如实保留，未手动掩盖）**：
  - 本用例仅跑 **原理图阶段**，未执行 PCB 交接与打样；
  - 截图可见部分超宽右缘端口标签略微超出虚线子框右边界（自动排布框距尚可进一步放宽）；
  - 最新 DRC 日志（`schDrcLog_2026-12-29.txt`）记录了 `T2` 返工后产生的少量多部件位号 `.2` 信息提示及 `U124` / `C38` 引脚悬空警告（均非错误）；
  - 前一轮 S4 终审报告记录的 3 类待跟进项：`U1.AC10` 电源归属受线段几何限制、15 页重命名 API 返回 `ret=false`、T7 `circuit.yaml` delta 待同步。

## 目录与验真命令
- [`prompt.md`](./prompt.md) — 原始需求与运行条件
- [`assets/rk3399-31-audit.png`](./assets/rk3399-31-audit.png) — 控制台「项目审计与运行数据」面板实拍
- [`assets/rk3399-31-SCH-DRC.png`](./assets/rk3399-31-SCH-DRC.png) — 嘉立创官方 `DRC` 检查实拍（`0` 致命错误 / `0` 错误 / `120` 警告 / `15` 信息）
- [`assets/rk3399-31-subsymbols.png`](./assets/rk3399-31-subsymbols.png) — RK3399 31 个子符号（Bank A~AL）全排布大图
- [`assets/rk3399-31-subsymbols2.png`](./assets/rk3399-31-subsymbols2.png) — `P2_PMIC_RK808D` 返工重画页实拍（RK808-D 主控 + 32.768kHz + RTC 备份 + Buck/LDO 去耦阵）
- [`assets/SCH_Schematic1_2026-12-29.pdf`](./assets/SCH_Schematic1_2026-12-29.pdf) — AI 生成的 26 页原理图导出 PDF（`1.47 MB`）
- [`project/ProPrj_RK3399_2026-12-29.epro2`](./project/ProPrj_RK3399_2026-12-29.epro2) — 嘉立创 EDA 专业版工程备份（`1.61 MB`）
- [`audit/schDrcLog_2026-12-29.txt`](./audit/schDrcLog_2026-12-29.txt) — 嘉立创官方 DRC 原始导出日志（`14.6 KB`）
- [`audit/eda-audit-bundle-RK3399-2026-12-29T01-46-11.zip`](./audit/eda-audit-bundle-RK3399-2026-12-29T01-46-11.zip) — 防篡改审计与复现包（`46.34 MiB`，选项 A 直接随仓留档，已验证零原参考 PDF、零 API Key）

```bash
# 本地校验防篡改哈希链与文件完整性
bun run audit:bundle verify examples/case-01-rk3399/audit/eda-audit-bundle-RK3399-2026-12-29T01-46-11.zip
bun run audit:bundle inspect examples/case-01-rk3399/audit/eda-audit-bundle-RK3399-2026-12-29T01-46-11.zip
```
