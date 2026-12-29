# JLC(Easy) EDA-Pi Agents 🐾

> **说一句话，让 AI 在嘉立创 EDA 专业版里替你从搜料、画图、建封装，一路干到布局布线、DFM 体检和官方 DRC 验真。**
>
> **免 `.eext` 插件 · 零 Node / 零 Python 开箱桌面版 · 参赛赛道**：**AI Agent 赛道（Agent / Workflow）** · **话题**：#嘉立创EDA AI生态热身赛

[![CI](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/actions/workflows/ci.yml/badge.svg)](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/Version-0.3.2--rc.3-f59e0b)](./docs/VERSIONING.md)
[![Desktop](https://img.shields.io/badge/Desktop-Win%20NSIS%20%2F%20Linux%20DEB%20%C2%B7%20Zero%20Node%20%2F%20Python-47848F?logo=electron&logoColor=white)](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases/tag/v0.3.2-rc.3)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

<!-- TODO: 录制完成后在此插入 15s 核心演示 GIF -->

---

## ✨ 能做什么？

不只是“从零画一张原理图”，而是把整套硬件工程流水线装进一个本地桌面工作台：

| 场景 | 你只需说一句 | 实际得到什么 |
|---|---|---|
| **从零画整板** | “设计一块 45×30mm 2 层 Type-C 充电 + 3.3V LDO 小板” | 自动选型查 PDF、电气验算、画原理图、2~8 层异形布局布线铺铜，直到嘉立创 DFM 与官方 DRC `0` 报错 `0` 飞线 |
| **冷门料 / 淘宝模块现建封装** | “用这块淘宝 OLED 小模块接上 I2C” | `library` 建库猫查手册/排针资料，走 **复用系统封装 → 17 类 IPC 向导 → 自定义封装硬校验**，出双渲染图核对后回填工程 |
| **已有原理图增量改版** | “保留原电路不变，增量加一个温湿度传感器” | 跨块只读锚点局部施工不推倒重画，配 **`.eprj3` 语义级 Git Diff** 只看真改了哪颗料和位移 |
| **缺货 / 降本智能换料** | “这颗 LDO 缺货了，换立创有货替代” | 向量选型雷达召回跨厂替代系列 C 编号，重新啃手册做最坏角/MNA 验算通过后再替换 |
| **接手外部导入 `.eprj3` 精修** | “接手这个导入工程，查缺料、跑 DFM/SI-PI 并列修复计划” | 嘉立创导入成 `.eprj3` 后，一站式完成缺料排查、3 层嘉立创 DFM、5 大 SI/PI 后仿真与 DRC 收敛 |
| **一键防篡改审计复现包** | 点控制台导出 / `bun run audit:bundle` | 输出带 **SHA-256 哈希链台账**、HTML 报告、会话树与敏感信息脱敏的可复现 ZIP 包（支持 `verify` / `diff` / `replay`） |

---

## 🚀 怎么做？（3 分钟跑起来）

### 方式 A：直接下载预编译安装包（推荐 · 零环境折腾）
1. 确保本机已装好 **嘉立创 EDA 专业版 `>= 4.1.128`**（`lceda-pro` CLI 在系统 `PATH` 中，**无需装 `.eext` 插件、Node.js、Bun 或 Python**）；
2. 前往 [**`v0.3.2-rc.3` Release 页面**](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases/tag/v0.3.2-rc.3) 下载对应安装包（Windows `.exe` / Linux `.deb`）与 `SHA256SUMS.txt`；
3. （可选）PowerShell 校验完整性后双击安装：
   ```powershell
   Get-FileHash .\JLC-EDA-Pi-Agents-0.3.2-rc.3-win-x64-setup.exe -Algorithm SHA256
   Get-Content .\SHA256SUMS.txt
   ```
   *(升级/重装默认保留 `%APPDATA%\JLC EDA-Pi Agents\` 里的配置、对话与记忆库，不会丢家当。)*

### 开机 3 步配置
1. 右上角 **「设置 → 模型」**：填入任意 OpenAI / Anthropic / Gemini / 兼容中转 Key，给 **8 只分工角色**指派模型；
2. **「神经模型」**：默认已启用内置免 Python 运行时（Windows DirectML GPU → CPU 自动级联），点一下「测试」即可；
3. **「搜索、视觉与 RAG」**：按需开启联网搜料（支持 Gemini Grounding / 博查 / Serper / 智谱）、视觉看图与选型雷达。

### 复制这一句试试看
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

## 🧭 坦白局：当前边界

- **当前为 `v0.3.2-rc.3` 候选预发行版（`Pre-release`）**：欢迎试用并提 Issue；安装包暂未配置商业代码签名证书，SmartScreen 提示“未知发布者”时请核对 SHA-256。
- **平台范围**：已启用 GitHub Actions 双平台 CD（Windows `.exe` / Linux `.deb` 自动打包发布；macOS 分发待后续版本补齐）；NVIDIA CUDA 仍需可选自配 Python + `onnxruntime-gpu`。
- **物理底线**：内置仿真为线性小信号/瞬态分析，沙盒色块图不冒充官方 DRC，**所有最终放行一律以嘉立创 EDA 官方 `detailed_drc` 与 `0` 飞线为准**。
- **工程迁移范围**：内置迁移器负责嘉立创在线工程 / `.epro2` ↔ 本地 `.eprj3`；接手 KiCad / AD 工程请先经嘉立创官方导入成 `.eprj3` 后再交本平台精修。

---

## 🏆 参赛说明：AI Agent 赛道

本项目参加 [**嘉立创 EDA AI 驱动硬件开发工具生态热身赛**](https://oshwhub.com/activities/ai-hardware-tool-ecosystem)（**AI Agent 赛道**，统一话题：`#嘉立创EDA AI生态热身赛`；赛规要点整理自公开赛事说明，具体细则以官方活动页原文为准）。

- **工程与模型接入方式**：
  - **工程接入**：通过免 `.eext` 的嘉立创 EDA 专业版 **`lceda-pro` CLI** 实时读写画布并执行官方 DRC，同时原生读写本地 **`.eprj3` / `.esch2` / `.epcb2`** 工程文件（含语义级 Git Diff / Merge 与导出）。
  - **模型接入**：支持任意 **OpenAI / Anthropic / Gemini / 兼容中转 API** 及本地兼容端点，**8 个独立子会话角色可按站指派不同厂商模型**；另内置免 Python `OXME` 本地 ONNX 视觉/布局先验模型与双 INT8 RAG 向量引擎。
- **目标验收与提交清单**（当前如实标注，待用例跑完后逐项填入实测链接）：

| 赛规要求 / 验收维度 | 正常与异常场景验收方法 | 当前状态 |
|---|---|---|
| **GitHub 公开仓 & 连续提交记录** | 查仓库提交历史与零 Node.js GitHub Actions CI | ✅ 已满足（持续迭代） |
| **中文 README & 架构/技术说明** | [README.md](./README.md) + [docs/TECHNICAL-DETAILS.md](./docs/TECHNICAL-DETAILS.md) | ✅ 已满足 |
| **端到端设计闭环 & 异常拦截** | 正常：选型→建库→原理图→PCB→官方 `detailed_drc` / `0` 飞线；异常：同错 3 次熔断、`cotGuard` 32k 熔断、硬禁盘中孔、缺容差报 `UNKNOWN` | 🚧 核心测试已过，实板用例待补 |
| **至少 3 个可运行测试案例** | 拟放 [`examples/`](./examples/)：含 `prompt.md`、工程备份、渲染图、DRC 报告与 **`audit-bundle.zip`** 防篡改复现包 | 🚧 已完成 1/3（[`case-01-rk3399`](./examples/case-01-rk3399/)，`0` DRC 错误） |
| **多厂商模型兼容性验证（加分）** | 同一版本、同一份 Case 1 提示词跨厂商实测，记录模型名/版本/命令/耗时/Token/DRC/DFM | ⏳ 待补横评表 |
| **A/B 对照组（RAG / 提示词增强加分）** | 同模型、同需求对照开关知识库/避坑卡前后的错误率与效率变化 | ⏳ 选做待补 |
| **端到端演示视频** | 带话题 `#嘉立创EDA AI生态热身赛`，覆盖端到端画板 + 增量/换料/外部导入精修切片 | ⏳ 待录制 |

---

## 🏗️ 幕后到底有多硬？

不想让首页变成万字技术论文，但所有硬核底牌都在这里一行摊开：

| 模块 | 一句话亮点 |
|---|---|
| **8 只猫串行上下文卸载** | 核心是**无损的串行工作流上下文卸载**：过程垃圾随独立**子会话**丢弃，真源契约无损接力；硬件岗位边界清晰可**按站配不同模型省钱**，且**每站都是人可随时插手干预的子会话**（非黑盒） |
| **搜索 & PDF 小巧思** | 博查/Serper/Gemini Grounding/智谱意图路由 + 冷却熔断 + 登录墙拦截 + Jina 兜底；PDF URL 哈希缓存 + 拦截 `read` 误吞 + **原生切片 / 白底 PNG 双模视觉精读** |
| **7 个本地 ONNX 模型** | `OXME v1.0.0-apache2` 纯宽松 Apache-2.0 从零训练（全套 7 模型正式升 `v1.0.0`，SPDX 台账随包附带），内置 DirectML / CPU 免 Python 推理 |
| **双向量模型 + 5 大 RAG 沉淀库** | 离线 INT8 `EmbeddingGemma 2` + `GTE Reranker`（`RRF k=60` + `0.55` 闸门），驱动私有物料记忆 / 公开目录雷达（`69.9 MB` 种子）/ `oxme-v1.0.0` 蒸馏方案库 / `65` 卡 + `240` 条精选高频缺陷 / `28` 内置工具沙盒库 |
| **纯安全 Rust 内核** | `72` 文件 / `42,512` 行零依赖 `#![forbid(unsafe_code)]` Rust：3D 体素布线（禁盘中孔 / 八向颈缩 / 正交阻抗）、等长、`<0.2ms` MNA、SI/PI 审计、`Sense v3` |
| **三层隔离沙盒 & DFM** | `worker_threads` 64 MB 堆 + 纯 VM-Realm JS 沙盒、SCH 跨块锚点沙盒、PCB `(0,0)` 积木沙盒；3 层嘉立创 DFM（18+7+4 项）+ 5 大只读后仿真套件 |
| **审计、语义 Git & 纯 Bun CI** | `16 KB` 上下文无损卸载、`cotGuard` 上下文工程（`gated` 零开销按需注入 / 4 协议 Prefill 自愈 / `32k` 熔断折叠重跑）、`.eprj3` 语义级 Git、`opsLedger` 哈希链 & `audit-bundle` 复现包、零 Node.js GitHub Actions CI |

👉 **想深扒每一个设计细节、架构图、目录树、完整测试命令与路线图，请直奔：[📖 `docs/TECHNICAL-DETAILS.md` — 全栈技术说明书](./docs/TECHNICAL-DETAILS.md)**

---

## 📚 延伸阅读 & 开源协议

- **文档**：[全栈技术说明书](./docs/TECHNICAL-DETAILS.md) · [系统架构](./docs/ARCHITECTURE.md) · [PCB Block-First 主路径](./docs/PCB-LEVEL3-BLOCK-FIRST.md) · [版本号契约](./docs/VERSIONING.md) · [历史 Release](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases)
- **开源许可**：[Apache License 2.0](./LICENSE)（第三方组件与模型归属详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)、[`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](./packages/agent-assets/models/THIRD_PARTY_NOTICES.md) 与 [`packages/pinion-ui/LICENSE`](./packages/pinion-ui/LICENSE)）。
