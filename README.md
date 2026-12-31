# JLC(Easy) EDA-Pi Agents 🐾

> **不用旗舰模型，也能在嘉立创 EDA 专业版里「许愿出图」——从自然语言需求到选型验算、建封装、画原理图、2~8 层布局布线、丝印创作，一路跑到 DFM 体检与官方 DRC，全程附防篡改哈希链审计包可验真、可重放。**
>
> **免 `.eext` 插件 · 零 Node / 零 Python 开箱桌面版 · 8 角色无损串行上下文卸载 · 参赛赛道**：[**嘉立创 EDA AI 生态热身赛 · AI Agent 赛道**](https://oshwhub.com/activities/ai-hardware-tool-ecosystem) · **话题**：`#嘉立创EDA AI生态热身赛`

[![CI](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/actions/workflows/ci.yml/badge.svg)](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/Version-0.3.2--rc.4-f59e0b)](./docs/VERSIONING.md)
[![Desktop](https://img.shields.io/badge/Desktop-Win%20NSIS%20%2F%20Linux%20DEB%20%C2%B7%20Zero%20Node%20%2F%20Python-47848F?logo=electron&logoColor=white)](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases/tag/v0.3.2-rc.4)
[![Rust](https://img.shields.io/badge/Rust%20Core-42.5k%20LOC%20%C2%B7%20forbid(unsafe)-dea584?logo=rust&logoColor=white)](./docs/TECHNICAL-DETAILS.md)
[![OXME](https://img.shields.io/badge/Neural%20Models-OXME%20(Apache--2.0)-8b5cf6)](https://github.com/bac213/oxme)
[![Audit](https://img.shields.io/badge/Audit%20Bundle-SHA--256%20Hash%20Chain-10b981)](./examples/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

---

## 🖼️ 实机战果（三大测试集全附 `.epro2` 工程与防篡改审计包）

| [**Case 01：RK3399 26 页主板级原理图复刻**](./examples/case-01-rk3399/) | [**Case 02 · Run 01：555 呼吸灯（DeepSeek 基线）**](./examples/case-02-breath-555/run-01-deepseek/) |
| :---: | :---: |
| <img src="./examples/case-01-rk3399/assets/rk3399-31-subsymbols.png" alt="RK3399 31 个子符号排布" width="100%" /> | <img src="./examples/case-02-breath-555/run-01-deepseek/assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20001911.png" alt="555 呼吸灯 DeepSeek 基线 PCB" width="100%" /> |
| `493` 器件 / `517` 网络 · 双轻量 Flash · **`57` 子会话 · 官方 SCH DRC `0` 错误** | 6 颗 LED 正六边形环形 + `555` + 四角 M2 + 中文丝印 · `4/4` 考题通关 |
| [**Case 02 · Run 02：12 模型 / 12 厂商接力 · 顶层**](./examples/case-02-breath-555/run-02-hunaohuaban-1st/) | [**Case 02 · Run 02：底层正弦呼吸波丝印插画**](./examples/case-02-breath-555/run-02-hunaohuaban-1st/) |
| <img src="./examples/case-02-breath-555/run-02-hunaohuaban-1st/assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20095738.png" alt="555 呼吸灯 12 模型接力 PCB 顶层" width="100%" /> | <img src="./examples/case-02-breath-555/run-02-hunaohuaban-1st/assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20095848.png" alt="555 呼吸灯 12 模型接力 PCB 底层" width="100%" /> |
| 零五大闭源开局 · **官方 PCB `detailed_drc: 0/0`** · `V1.0 2026-12` 日期修复实机生效 | `SubQ Savant 1.5` 背面正弦呼吸波双框矢量插画 · **丝印成功率 `92.0%`** |
| [**Case 03 · Run 01：低功耗密封检测装置 PCB（NFC 螺旋线圈）**](./examples/case-03-seal-detector/run-01-deepseek/) | [**Case 03 · Run 01：STM32L010 原理图页**](./examples/case-03-seal-detector/run-01-deepseek/) |
| <img src="./examples/case-03-seal-detector/run-01-deepseek/assets/pcb-2d-nfc-coil.jpg" alt="Case 03 低功耗密封检测装置 13.56MHz NFC 线圈 PCB" width="100%" /> | <img src="./examples/case-03-seal-detector/run-01-deepseek/assets/sch-p2-mcu-stm32l010.png" alt="Case 03 STM32L010F4P6 原理图" width="100%" /> |
| **13.56MHz 平面螺旋线圈 + 全层斜网格禁铺铜** · 正反双供电座 · **`detailed_drc: 0/0` · 丝印 `98.5%`** | `STM32L010F4P6`（Stop `0.34µA`）· `4.7k` I2C 上拉 + DNP 调试位 · **首包内嵌 `eda-canvas-replay/v2`** |

<!-- TODO: 录制完成 Take 7 beauty 自动追镜头重放后，在此替换/追加 15s 核心演示 GIF -->

---

## ✨ 核心设计：让大模型专注工程决策，物理与防错交给确定性底座

纯文本/轻量化 Skill 工作流非常灵活，而在面对**多页主板级原理图、异形双层 PCB 与严苛制造规则**时，本项目选择把「空间直觉、几何求解、状态核对与防错门禁」下沉为独立工程底座，让轻量与平价模型也能稳定产出可核验的板子：

| 核心能力 | 本项目的工程实现 |
|---|---|
| **开箱即用的桌面工作台** | **免 `.eext` · 零 Node / 零 Python** Electron 桌面安装包（内置 Bun + DirectML GPU），安装即跑，无需额外配置外部宿主或脚本环境 |
| **确定性物理与空间求解** | **`42,512` 行零依赖 `#![forbid(unsafe_code)]` Rust**（3D 体素布线 / 硬禁盘中孔 / 八向颈缩 / 正交阻抗 / `<0.2ms` MNA）+ [**7 个 Apache-2.0 从零训练本地 ONNX（OXME）**](https://github.com/bac213/oxme)，把坐标规划与电气验算从模型负担中剥离 |
| **无损串行上下文卸载** | **8 角色短寿命独立子会话**：每站过程日志随会话回收，真源契约落盘接力，且**每站人均可随时插手干预**；实测扛住 **26 页 RK3399 / `450.9M` Token / `95.6%` 缓存** |
| **审改分离与诚实门禁** | **HTTP RBAC 审改隔离** + **双轨评审契约（`copper` / `silk`）** + **3 层嘉立创 DFM** + **官方 `detailed_drc` 唯一终审**；Run 02 终审如实拦截 `10` 条约束违反（`needs_fix` 不放水） |
| **低成本多模型通用性** | **按站自由搭配不同厂商模型**：实测仅靠轻量 Flash 扛完 26 页主板原理图；Case 02 累计实际跑板接入 **`13` 家独立模型厂商**（Run 02 零五大闭源开局，**`12` 家独立厂商接力**推进到 PCB DRC `0/0`） |
| **可核验、可重放的审计闭环** | **SHA-256 哈希链审计包 `audit-bundle.zip`** + **跨版本双轨重放 `eda-canvas-replay/v2` & `eda-canvas-snapshot/v1`**，评委一行命令离线验真、对比与编译重放 |

---

## 📊 三大实测集与战绩：不靠 PPT，用哈希链审计包说话

> **测试集分区说明**：**Case 01 区 = 极限压测集** · **Case 02 区 = 统一提示词的厂商兼容测试集** · **Case 03 区 = 实战任务集**。
> 以下每条数据均绑定**当时实测的代码版本与原始防篡改审计包**（不事后涂改历史结果）；**随着平台版本更新，各测试集均可能重新回归重测**。

| 测试集区 | 用例 / 批次 | 测试版本（快照） | 规模 / 模型阵容 | 关键实测指标 | 验真状态 |
|---|---|---|---|---|---|
| **Case 01 区**<br/>极限压测集 | [**`case-01-rk3399`**](./examples/case-01-rk3399/)<br/>NanoPi NEO4 主板级原理图 | `v0.3.2-rc.2 → rc.3`<br/>`f31217f`（后续已修 `v23`~`v26`） | `26` 页 / `493` 件 / `517` 网<br/>双轻量 Flash：`deepseek-v4.1-flash` + `mistral-5-flash` | `57` 子会话 / `3,082` 轮 / `450.9M` tok（**缓存 `95.6%`**）/ API 计价 **`\$11.90`**（常规 Plan `~15%`）/ 工具 `94.5%` | ✅ 官方 SCH DRC **`0` 错**<br/>审计包 `441/441` `VALID`（`2,412` 条台账） |
| **Case 02 区**<br/>统一提示词的<br/>厂商兼容测试集 | [**`run-01-deepseek`**](./examples/case-02-breath-555/run-01-deepseek/)<br/>555 环形呼吸灯 · 基线 | `v0.3.2-rc.3`<br/>`242f51d`（后续已修 `v28`/`v29`） | 2 层 6 LED + Type-C 锂电<br/>`DeepSeek-Flash` 基线（+ `opencode-go` 初始 7 轮） | `10` 会话 / `603` 轮 / `130.2M` tok（**缓存 `97.5%`**）/ 工具 `91.5%`（丝印 `69.6%`）/ `0` 熔断 | ✅ `4/4` 隐含考题通关<br/>审计包 `198/198` `VALID`（`603` 条台账） |
| **Case 02 区**<br/>统一提示词的<br/>厂商兼容测试集 | [**`run-02-hunaohuaban-1st`**](./examples/case-02-breath-555/run-02-hunaohuaban-1st/)<br/>第一届胡闹画板（同提示词） | `v0.3.2-rc.3+`<br/>`d977932`（含 `v28`/`v29` 修复） | 同 [`prompt.md`](./examples/case-02-breath-555/prompt.md)<br/>**`12` 模型 / `12` 独立厂牌接力**（零五大闭源开局） | `12` 会话 / `518` 轮 / **`50.3M` tok（较基线 `-61.4%`）**/ 工具 **`94.6%`** / 丝印 **`92.0%`（`+22.4%`）**/ 已计价 `\$6.39` | ✅ `sch_drc: PASS` · PCB `detailed_drc: 0/0`<br/>终审如实 `needs_fix` · 审计包 `181/181` `VALID` |
| **Case 03 区**<br/>实战任务集 | [**`case-03-seal-detector`**](./examples/case-03-seal-detector/run-01-deepseek/)<br/>低功耗密封检测提示装置（NFC 线圈 + 气压 + 霍尔 + 压电蜂鸣） | `v0.3.2-rc.4`<br/>`5e2f445`（含 `v30`–`v33`） | 2 层双面（AAA/纽扣 + 2.4G 预留）<br/>`DeepSeek` + `MiniMax-M4` Advisor（`44` 次） | `22` 会话 / `2,029` 轮 / `615.7M` tok（**缓存 `97.7%`**）/ 工具 `93.4%` / 丝印 **`98.5%`** / 已计价 `\$5.72`* | ✅ `sch_drc: PASS` · `ratlines: 0` · `detailed_drc: 0/0` · `dfm: PASS`（`sim: FAIL 3b/5w` 留档）<br/>审计包 `279/279` `VALID`（**内嵌 `v2` 重放**） |

> **赛规加分项 · 多厂商模型接入验证**：`Case 02`（统一提示词）两批实测**实际发请求跑板累计已接入 `13` 家独立模型厂商**（Run 01 `DeepSeek` + Run 02 **`12` 家独立厂商接力**，另不含待命未触发的美团 `LongCat`）。具体接入的每一家模型清单、渠道、完赛/替补情况与实测表现，详见 [**`examples/case-02-breath-555/README.md`**](./examples/case-02-breath-555/)。

### 评委一行命令验真（离线校验 + 编译跨版本重放剧本）
```bash
# 1. 校验防篡改 SHA-256 哈希链与包内全部文件完整性
bun run audit:bundle verify examples/case-02-breath-555/run-02-hunaohuaban-1st/audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip

# 2. 查看模型、耗时、Token、门禁结论与 Top 报错锚点
bun run audit:bundle inspect examples/case-02-breath-555/run-02-hunaohuaban-1st/audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip

# 3. 离线编译跨版本双轨重放剧本（eda-canvas-replay/v2：纯净 beauty 轨 + 踩坑 director 轨）
bun run audit:bundle compile-replay examples/case-02-breath-555/run-02-hunaohuaban-1st/audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip --out canvas-replay-run02.json
```

---

## ✨ 能做什么？

| 场景 | 你只需说一句 | 实际得到什么 |
|---|---|---|
| **从零画整板** | “设计一块 45×30mm 2 层 Type-C 充电 + 3.3V LDO 小板” | 自动选型查 PDF、电气验算、画原理图、2~8 层异形布局布线铺铜与丝印，直到嘉立创 DFM 与官方 DRC `0` 报错 `0` 飞线 |
| **冷门料 / 淘宝模块现建封装** | “用这块淘宝 OLED 小模块接上 I2C” | `library` 建库猫查手册/排针资料，走 **复用系统封装 → 17 类 IPC 向导 → 自定义封装硬校验**，出双渲染图核对后回填工程 |
| **已有原理图增量改版** | “保留原电路不变，增量加一个温湿度传感器” | 跨块只读锚点局部施工不推倒重画，配 **`.eprj3` 语义级 Git Diff** 只看真改了哪颗料和位移 |
| **缺货 / 降本智能换料** | “这颗 LDO 缺货了，换立创有货替代” | 向量选型雷达召回跨厂替代系列 C 编号，重新啃手册做最坏角/MNA 验算通过后再替换 |
| **接手外部导入 `.eprj3` 精修** | “接手这个导入工程，查缺料、跑 DFM/SI-PI 并列修复计划” | 嘉立创导入成 `.eprj3` 后，一站式完成缺料排查、3 层嘉立创 DFM、5 大 SI/PI 后仿真与 DRC 收敛 |
| **审计包 + 跨版本视频重放** | 点控制台导出 / `bun run audit:bundle` | 输出带 **SHA-256 哈希链台账**、HTML 报告、会话树与 **`eda-canvas-replay/v2` 双轨重放剧本**（`native_ir` / `tool_compat`）的可复现 ZIP 包，并支持 `video-script` 导出分镜 HTML 播放器与字幕 |

---

## 🚀 3 分钟跑起来

### 方式 A：直接下载预编译安装包（推荐 · 零环境折腾）
1. 确保本机已装好 **嘉立创 EDA 专业版 `>= 4.1.128`**（`lceda-pro` CLI 在系统 `PATH` 中，**无需装 `.eext` 插件、Node.js、Bun 或 Python**）；
2. 前往 [**`v0.3.2-rc.4` Release 页面**](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases/tag/v0.3.2-rc.4) 下载对应安装包（Windows `.exe` / Linux `.deb`）与 `SHA256SUMS.txt`；
3. （可选）PowerShell 校验完整性后双击安装：
   ```powershell
   Get-FileHash .\JLC-EDA-Pi-Agents-0.3.2-rc.4-win-x64-setup.exe -Algorithm SHA256
   Get-Content .\SHA256SUMS.txt
   ```
   *(升级/重装默认保留 `%APPDATA%\JLC EDA-Pi Agents\` 里的配置、对话与记忆库。)*

**开机 3 步配置**：右上角「设置 → 模型」填入任意 OpenAI / Anthropic / Gemini / 兼容中转 Key 给 **8 只角色**指派模型 → 「神经模型」点一下「测试」（默认免 Python DirectML GPU → CPU 自动级联）→ 「搜索、视觉与 RAG」按需开启联网搜料与选型雷达。

**复制这一句试试看**：
```text
帮我从零设计一块 45mm × 30mm 的 2 层小板：通过板边贴齐的 USB Type-C 16P 接口 5V 受电（带基础 ESD 保护），给单节锂电池做充电管理（含充电/充满指示灯与 2Pin 电池座），同时稳压输出 3.3V/500mA（带电源指示灯与排针引出）并留 4 个 M2 定位孔，一路完成选型验算、原理图、PCB 布局布线铺铜，直到嘉立创 DFM 与官方详细 DRC 0 报错 0 飞线。
```

### 方式 B：从源码运行 / 自己打包（只需 Bun `>= 1.4`）
```bash
bun install
cd packages/pinion-ui && bun install --frozen-lockfile && cd ../..

# 开发启动（Daemon :49620 + Console :49630），或加跑桌面壳 bun run dev:desktop
bun run build
bun scripts/launch-pinion.mjs

# 一键打包桌面安装包（输出至 release/dist/）
bun run release
```

---

## 🏆 赛规逐项对照与目标验收表（AI Agent 赛道）

本项目参加 [**嘉立创 EDA AI 驱动硬件开发工具生态热身赛**](https://oshwhub.com/activities/ai-hardware-tool-ecosystem)（**AI Agent 赛道**，赛期 `2026-12-03` – `2027-02-12`，统一话题：`#嘉立创EDA AI生态热身赛`；细则以官方活动页原文为准）。

- **工程接入**：免 `.eext` 的嘉立创 EDA 专业版 **`lceda-pro` CLI** 实时读写画布与官方 DRC + 原生读写本地 **`.eprj3` / `.esch2` / `.epcb2`**（含语义级 Git Diff / Merge 与导出）。
- **模型接入**：任意 OpenAI / Anthropic / Gemini / 兼容中转及本地兼容端点，**8 个角色按站指派不同厂商模型**；内置免 Python `OXME` ONNX 先验与双 INT8 RAG 引擎。

| 赛规要求 / 评审维度 | 验收方式与证据 | 当前状态 |
|---|---|---|
| **GitHub 公开仓 & 连续 Commit** | 公开仓持续提交记录 + 零 Node.js GitHub Actions CI（`checks` / `daemon-tests` / `rust`） | ✅ 已满足（持续迭代） |
| **中文 README & 架构/技术说明** | [README.md](./README.md) + [docs/TECHNICAL-DETAILS.md](./docs/TECHNICAL-DETAILS.md) | ✅ 已满足 |
| **端到端闭环 & 官方 DRC 核对** | 正常：选型→建库→原理图→PCB→丝印→官方 `detailed_drc` / `0` 飞线；异常：同错熔断、`cotGuard` 32k 熔断、硬禁盘中孔、缺容差报 `UNKNOWN` | ✅ 核心与双案例已跑通（`case-02` 实测 `detailed_drc: 0/0`） |
| **安全边界与防错门禁（加分）** | 审改分离 RBAC、`pcbReviewContract` 双轨版本闸门、3 层嘉立创 DFM；Run 02 终审如实拦截 `10` 条约束违反拒绝涂绿 | ✅ 已实板验证 |
| **至少 3 个可运行测试案例** | [`examples/`](./examples/)：含 `prompt.md`、`.epro2`、实拍图、原理图 PDF 与 **`audit-bundle.zip`** 防篡改复现包 | ✅ **`3/3` 已完赛齐备**（[`case-01`](./examples/case-01-rk3399/) · [`case-02`](./examples/case-02-breath-555/) · [`case-03`](./examples/case-03-seal-detector/)，全附已验真审计包与 `.epro2`！） |
| **多厂商模型兼容性验证（加分）** | 同一提示词累计实际跑板接入 **`13` 家独立模型厂商**（详见 [`case-02-breath-555/README.md`](./examples/case-02-breath-555/)） | ✅ 已完成（见 [`case-02-breath-555`](./examples/case-02-breath-555/)） |
| **可复现审计与跨版本重放（加分）** | `ops-ledger.jsonl` SHA-256 哈希链 + `audit-bundle` (`verify`/`inspect`/`diff`/`compile-replay`/`replay`/`video-script`) | ✅ 已落地并附 3 个已验真真实包 |
| **A/B 对照组（RAG / 避坑卡增强）** | 同模型、同需求对照开关知识库/避坑卡前后的错误率与效率变化 | ⏳ 选做待补 |
| **端到端演示视频** | 带话题 `#嘉立创EDA AI生态热身赛`，覆盖端到端画板 + `beauty` 自动追镜头重放 + 增量/换料/精修切片 | ⏳ 待录制 |

---

## 🏗️ 幕后硬核底座（一屏速览）

| 模块 | 一句话亮点 |
|---|---|
| **8 只猫无损串行上下文卸载** | 过程垃圾随短寿命独立**子会话**蒸发，真源契约无损接力；岗位边界清晰可**按站配不同模型省钱**，且**每站都是人可随时插手干预的子会话** |
| **搜索 & PDF 精读小巧思** | 博查 / Serper / Gemini Grounding / 智谱意图路由 + 冷却熔断 + 登录墙拦截 + Jina 兜底；PDF URL 哈希缓存 + 拦截 `read` 误吞 + **原生切片 / 白底 PNG 双模视觉精读** |
| **7 个 Apache-2.0 本地 ONNX** | [**`OXME`**](https://github.com/bac213/oxme) 纯宽松从零训练（`Sense` / `Draft` / `Draft-Judge` / `Micro-Judge` 已升 **`v1.1.0-apache2`**，`Macro` / `Micro` 保持 `v1.0.0-apache2`；**完整 SPDX 台账数据见姐妹仓 [`bac213/oxme`](https://github.com/bac213/oxme)**），内置 DirectML / CPU 免 Python 推理 |
| **双向量模型 + 5 大 RAG 库** | 离线 INT8 `EmbeddingGemma 2` + `GTE Reranker`（`RRF k=60` + `0.55` 闸门），驱动私有物料记忆 / 公开目录雷达（`69.9 MB` 种子）/ `oxme-v1.1.0` 蒸馏方案库（`560` 方案 + `560` 子模块 + `250` 整板）/ `741` 种子模块 + `65` 卡 + `240` 条高频缺陷 / `28` 内置工具沙盒库 |
| **纯安全 Rust 物理内核** | `72` 文件 / `42,512` 行零依赖 `#![forbid(unsafe_code)]` Rust：3D 体素布线（禁盘中孔 / 八向颈缩 / 正交阻抗）、等长、`<0.2ms` MNA、SI/PI 审计、`Sense v3` |
| **三层隔离沙盒 & DFM** | `worker_threads` 64 MB 堆 + 纯 VM-Realm JS 沙盒、SCH 跨块锚点沙盒、PCB `(0,0)` 积木沙盒；3 层嘉立创 DFM（18+7+4 项）+ 5 大只读后仿真套件 |
| **跨版本审计重放 & 纯 Bun CI** | `16 KB` 上下文无损卸载、`cotGuard` 32k 熔断、`.eprj3` 语义级 Git、`opsLedger` 哈希链、`eda-canvas-replay/v2` + `eda-canvas-snapshot/v1` 双轨重放、零 Node.js GitHub Actions CI |

👉 **想深扒每一个设计细节、架构图、目录树、完整测试命令与路线图，请直奔：[📖 `docs/TECHNICAL-DETAILS.md` — 全栈技术说明书](./docs/TECHNICAL-DETAILS.md)**

---

## 🧭 坦白局：当前边界

- **候选预发行版（`v0.3.2-rc.4 Pre-release`）**：安装包暂未配置商业代码签名证书，SmartScreen 提示“未知发布者”时请核对 SHA-256；macOS 分发待补齐；NVIDIA CUDA 需可选自配 Python + `onnxruntime-gpu`。
- **物理与门禁底线**：内置仿真为线性小信号/瞬态分析，沙盒色块图不冒充官方 DRC，**所有最终放行一律以嘉立创 EDA 官方 `detailed_drc` 与 `0` 飞线为准**。
- **工程迁移范围**：内置迁移器负责嘉立创在线工程 / `.epro2` ↔ 本地 `.eprj3`；接手 KiCad / AD 工程请先经嘉立创官方导入成 `.eprj3` 后再交本平台精修。
- **如实保留历史瑕疵**：`case-02` Run 01 的 `V1.0 2026-08` 旧日期与 `MH2` 贴边已在 `v29` 修复；Run 02 的 `needs_fix`（`10` 条约束违反 + `jlc_acute_angle` 误判待修）均按原始审计包如实留档，不事后涂改。

---

## 🙏 感谢名单 & 致谢

- [**`MiniMax-AI/minimax-code`**](https://github.com/MiniMax-AI/minimax-code) 与对应架构论文 [**`arXiv:2612.13801`**（*MiniMax Code: Harness Engineering for Agent Efficiency*）](https://arxiv.org/abs/2612.13801)：本项目在 **Advisor 顾问模式、Token / 注意力 / 杠杆三层 Harness 效率工程**上的重要灵感来源（完整第三方组件、模型与论文致谢详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）。
- [**`OXME`**](https://github.com/bac213/oxme)：姐妹仓库，纯宽松 Apache-2.0 从零训练的 7 个本地神经 EDA 模型（当前混合 `v1.1.0-apache2` / `v1.0.0-apache2`）、`oxme-v1.1.0` 蒸馏 RAG 资产与**完整开源硬件 SPDX 台账数据**。
- **嘉立创 EDA 专业版 & 开源硬件社区**：感谢官方开放 CLI/文档能力与广大开源硬件作者。

---

## 📚 延伸阅读 & 开源协议

- **文档与姐妹仓**：[神经模型仓库 OXME](https://github.com/bac213/oxme) · [实测用例总览](./examples/) · [全栈技术说明书](./docs/TECHNICAL-DETAILS.md) · [系统架构](./docs/ARCHITECTURE.md) · [PCB Block-First 主路径](./docs/PCB-LEVEL3-BLOCK-FIRST.md) · [版本号契约](./docs/VERSIONING.md) · [历史 Release](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases)
- **开源许可**：[Apache License 2.0](./LICENSE)（第三方组件与模型归属详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)、[`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](./packages/agent-assets/models/THIRD_PARTY_NOTICES.md) 与 [`packages/pinion-ui/LICENSE`](./packages/pinion-ui/LICENSE)）。
