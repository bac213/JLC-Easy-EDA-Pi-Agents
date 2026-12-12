# JLC(Easy) EDA-Pi Agents

> **参赛话题**：#嘉立创EDA AI生态热身赛
>
> **面向嘉立创 EDA 专业版（EasyEDA Pro）的多智能体 AI 硬件开发平台**
>
> 从需求拆解、真实立创商城选型与数据手册核验、常用物料本地混合 RAG 记忆，到原理图自动绘制、网表不变性回滚与电气审图闭环。

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Bun](https://img.shields.io/badge/Bun-%E2%89%A51.2-fbf0df?logo=bun&logoColor=black)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![EasyEDA Pro](https://img.shields.io/badge/EasyEDA%20Pro-JLCEDA-1677FF)](https://pro.lceda.cn/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

> **架构升级（M0）**：主线已切换为**免 `.eext` 扩展**方案——**纯 `lceda-pro` CLI** 直接驱动嘉立创 EDA 专业版，配合**跨平台 Electron 桌面端（开发中）**承载交互；原先的 `.eext` 桥接扩展已归档至 [`legacy/eext-shell/`](./legacy/eext-shell) 作为历史参考，默认构建不再包含它。

---

## 核心特性

### 1. 多角色硬件工程编排（Pi Coding Agent）
将复杂电路拆解为职责隔离的专职 Agent，全部通过强类型 Zod 协议（`plan.yaml` / `circuit.yaml`）交接，杜绝“一锅炖幻觉”：
- **总编排器（Orchestrator）**：拆解系统模块、管理任务状态机、派发独立子会话与图页 Worktree 隔离、汇总审图结论。
- **器件选型（Selection）**：调用真实立创商城检索、自动下载并精读官方 PDF 数据手册（按页切片 / 渲染白底 PNG / 可选 OCR 与视觉模型自动路由），支持多步 `replace` / `append` 分块交付大模块产物。
- **原理图绘制（Script）**：基于 **0.1 inch 二维整数网格 A\* 自动布线引擎**、干线汇流、NC 引脚打叉、引脚朝向引出与碰撞避让，将蓝图稳定落盘到嘉立创 EDA 专业版画布。
- **电气审图与整理（Audit）**：执行器件与网络表比对、悬空/短路/穿线检测、自动整理布局，具备**网表不变性指纹校验与异常自动回滚**机制，且禁止审图角色擅自删改 BOM。

### 2. 常用物料记忆与混合 RAG 引擎（零编译依赖 + 防膨胀）
让选型 Agent 越用越懂你的常用库，告别每次重复盲搜基础阻容与核对旧料引脚：
- **交付即沉淀**：选型 `finalize` 自动去重入库（按 `LCSC` 编号聚合频次、封装、已核验引脚表与来源项目），审图通过自动将 `candidate` 升级为 `verified`；支持可选的后台异步轻量归纳（仅喂几 KB 交付物提炼用途标签与避坑笔记，不占用选型会话上下文）。
- **三路混合检索 + 反哺实时搜料**：
  1. 结构化硬过滤（封装、基础库、信任等级、自动过滤拉黑料）；
  2. 原生 `node:sqlite` FTS5 全文检索（含 CJK bigram 中文分词增强）；
  3. 可插拔语义向量 RRF 融合 + Cross-Encoder 精排（重排器同时反哺立创实时 `search_parts` 结果去噪）。
- **本地离线默认 + 外部大模型无缝兼容**：
  - 本地零 API 费方案：进程内 ONNX 运行 **`EmbeddingGemma 2`（text-only q4, 256d MRL）** + **`gte-multilingual-reranker-base`（quantized）**（均为 Apache 2.0，懒加载 + 5 分钟空闲自动卸载）；
  - 外部/自部署兼容：标准 `POST /v1/embeddings` 与 `POST /v1/rerank` 协议，可直接接入 vLLM（如 `Alibaba-NLP/UEmbed-9B`）、Ollama、Jina、Cohere、硅基流动、OpenAI 等，外部宕机自动降级至 FTS5 绝不阻塞 Agent。
- **双库隔离 & 6 重防膨胀**：`parts-memory.db`（真相库）与 `parts-vectors.db`（向量缓存库）物理分离，按 `space_id` 隔离多模型空间、FP16/Int8 量化存盘、热字段更新不重写 FTS/向量、LRU 自动淘汰闲置空间、`auto_vacuum = INCREMENTAL` 与 WAL 上限控制。

### 3. Pinion Web 控制台（Next.js 16 + Bun）
- **工程会话管理**：绑定嘉立创 EDA 工程影子目录、多子会话并行与状态监控、支持**会话节点回滚（Rewind）**与异常消息恢复。
- **精细化模型与工具控制**：支持按 Agent 角色分配不同模型与推理强度（`thinkingLevels`）、自动识别模型视觉/PDF 能力、多配置方案预设（`ConfigPresetsBar`）、未启用视觉/OCR/记忆库时在启动和每轮 `before_agent_start` 动态摘除对应工具。
- **独立「常用物料库」管理面板**：支持混合 RAG 检索与列表浏览、信任等级切换（置顶 / 已验证 / 待验 / 拉黑）、核验引脚查看、用途标签与避坑笔记编辑、单颗录入与 JSON 批量导入，以及数据库体积监控与一键压缩/重建索引。

---

## 系统架构

项目已升级为「免 `.eext` 扩展、纯 `lceda-pro` CLI + 跨平台 Electron 桌面端（开发中）」为主线的架构：不再依赖安装在 EDA 沙箱里的扩展壳，而是由 `agent-daemon` 直接通过 `lceda-pro` 命令行驱动嘉立创 EDA 专业版完成器件放置、连线与网表回读，桌面端负责会话、设置与工程管理。旧的 `.eext` 桥接通道（`/ws/eext`）与源码仅保留在 `legacy/eext-shell/` 中作为历史参考。

```mermaid
flowchart LR
    User["硬件工程师"] <--> UI["Pinion UI Console<br/>Next.js 16 + Bun (:49630)"]
    UI <--> Desktop["Electron Desktop<br/>跨平台桌面端（开发中）"]
    UI <--> Pi["Pi Coding Agent<br/>Orchestrator / Selection / Script / Audit"]
    Pi <--> Assets["agent-assets<br/>Prompts / Skills / eda-tools"]
    Assets <--> Daemon["agent-daemon<br/>Node.js 22 (:49620)"]
    Daemon <--> CLI["lceda-pro CLI<br/>本地命令行驱动"]
    CLI <--> EDA["嘉立创 EDA 专业版<br/>EasyEDA Pro"]
    Daemon <--> Parts["LCSC / Datasheet / WebSearch<br/>PDF 切片 · OCR · Vision"]
    Daemon <--> Mem["Parts Memory RAG<br/>parts-memory.db + parts-vectors.db<br/>Local ONNX / OpenAI-Compat / Rerank API"]
```

---

## Monorepo 目录结构

```text
eda-pi-agent-monorepo/
├── packages/
│   ├── protocol/          # @eda-pi/protocol: plan.yaml / circuit.yaml / 审图与状态机 Zod Schema
│   ├── agent-daemon/      # @eda-pi/agent-daemon: 本地核心守护进程 (:49620)、布线/审计/选型/RAG 引擎
│   ├── desktop/           # @eda-pi/desktop: 跨平台 Electron 桌面端（开发中）
│   ├── agent-assets/      # 角色 Prompts、领域 Skills 与 Pi 扩展工具 (eda-tools)
│   └── pinion-ui/         # Pinion Web 控制台 (:49630)、API 路由、设置中心与常用物料库 UI
├── legacy/
│   └── eext-shell/        # 已归档的 .eext 桥接扩展壳与构建脚本（历史参考，不在 pnpm workspace 内）
├── scripts/               # 启动脚本 (launch-pinion.mjs) 与发布打包脚本 (bundle-release.mjs)
├── docs/                  # 架构文档 (ARCHITECTURE.md)
└── package.json           # Workspace 根脚本
```

---

## 快速开始

### 环境要求
- **Node.js** `>= 22.0`（使用原生 `node:sqlite` + FTS5，零 C++ 本地编译依赖）
- **pnpm** `>= 10`
- **Bun** `>= 1.2`（用于运行 `packages/pinion-ui`）
- **嘉立创 EDA 专业版（EasyEDA Pro）**，命令行工具 `lceda-pro` 需在 PATH 中（主线免装 `.eext` 扩展）

### 1. 安装依赖与构建
```bash
pnpm install
pnpm run build
```

> `pnpm run build` 只会依次构建 `@eda-pi/protocol` 与 `@eda-pi/agent-daemon`，**不再需要构建或安装 `.eext` 扩展**。桌面端（开发中）可单独用 `pnpm run build:desktop` / `pnpm run dev:desktop`；若要复刻历史桥接扩展，执行 `pnpm run build:eext-legacy`，产物落在 `legacy/eext-shell/build/dist/`，仅供历史参考。

### 2. 准备嘉立创 EDA 专业版
1. 安装并登录嘉立创 EDA 专业版，确认 `lceda-pro` CLI 可用（`lceda-pro --help`）；
2. 本项目通过该 CLI 直接打开并驱动工程，**不再需要安装任何本地 `.eext` 扩展**；
3. 旧版 `.eext` 桥接扩展已归档至 [`legacy/eext-shell/`](./legacy/eext-shell)，作为历史参考保留，主线不再依赖它。

### 3. 启动守护进程、Web 控制台与桌面端

**方式 A：一键启动（推荐）**
```bash
node scripts/launch-pinion.mjs
```

**方式 B：分终端开发模式（热重载）**
```bash
# 终端 1：启动 agent-daemon (http://127.0.0.1:49620)
pnpm run dev:daemon

# 终端 2：启动 Pinion UI (http://127.0.0.1:49630)
cd packages/pinion-ui
bun run dev

# 终端 3：启动跨平台 Electron 桌面端（开发中）
pnpm run dev:desktop
```

启动后访问 **http://127.0.0.1:49630**，在右上角/侧边栏「设置」中完成：
1. **模型**：填写任意内置提供商或自定义 OpenAI / Anthropic / Gemini / Coding Plan API Key；
2. **Agent 模型**：为编排、选型、绘制、审图等角色分别指定主力模型与推理强度；
3. **搜索与视觉**：按需配置联网搜索源（支持免费免 Key 引擎或 DeepSeek/Tavily/SearXNG）、专用视觉模型或文档 OCR；
4. **物料记忆与 RAG**：开箱即支持纯本地 FTS5，或一键切换「本地离线（EmbeddingGemma 2 + GTE Reranker）」/ 外部 vLLM `/v1/embeddings` + `/v1/rerank`。

---

## 测试与验证

```bash
# 1. 构建并运行 Daemon 全量单元测试（含原理图布局/审计、选型/PDF路由、多步提交、常用物料混合RAG）
pnpm run build:daemon
node --test packages/agent-daemon/test/*.test.mjs

# 2. Agent 资产（Prompts / Extensions）类型检查
pnpm run typecheck:assets

# 3. Pinion UI 类型检查与核心前端回归测试
cd packages/pinion-ui
bun x tsc --noEmit
bun test test/parts-memory-ui.test.ts test/theme.test.ts test/chat-autoscroll.test.ts test/tool-call-card.test.ts test/ui-layout.test.ts test/hydration.test.ts test/model-capabilities.test.ts test/agent-role-models.test.ts test/agent-models-section.test.ts test/model-picker-thinking.test.ts
```

---

## 隐私与安全说明

- 所有本地运行态数据与密钥均严格排除在 Git 之外（见 `.gitignore`）：
  - `release/`（含 `pi-home/auth.json`、`models.json`、`tools-config.json`、`sessions/`、`workspaces/`、`models-cache/`、`memory/`）
  - `*.db` / `*.db-wal` / `*.db-shm`（含 `pinion.db`、`parts-memory.db`、`parts-vectors.db`）
  - `.eda-agent/`、`.env*`、`*.log`
- 推送远程仓库前，建议执行 `git status` 确认不包含任何私有配置或本地快照文件。

---

## 路线图（Roadmap）

- [x] 多角色 Agent 协作流（编排 / 选型 / 原理图绘制 / 审图）与图页 Worktree 隔离
- [x] 0.1 inch 整数网格 A\* 原理图自动布线、网表不变性回滚与电气审计
- [x] 立创选型与数据手册 PDF 自动切片/渲染、多步分块 `submit_artifact`
- [x] 常用物料混合 RAG 记忆库（双 SQLite 防膨胀 + 本地 ONNX + 外部 API 插拔 + 前端管理面板）
- [ ] **CLI-First PCB Layout 引擎**：对接嘉立创 Pro CLI 与 `.eprj3` 工程，实现模块化 Floorplan + 三维栅格 PathFinder 拥堵协商路由 + 6 大降质探针召 LLM 破局（挪件 / 旋转 / Pin-Swap / 局部颈缩）+ 圆弧/贝塞尔美化 + 官方 DRC/DFM 与打板资料闭环

---

## 致谢（Acknowledgements）

本项目的构建离不开以下优秀的开源项目、开放模型与社区生态，特此致谢：

### 核心框架与控制台
- **[Pi Coding Agent](https://github.com/earendil-works/pi)**（`@earendil-works/pi-coding-agent`, MIT）：提供核心多智能体运行时、JSON-RPC 会话协议、工具扩展与 Skills 体系。
- **[Pinion](https://github.com/suyashmohan/pinion)**（MIT）：`packages/pinion-ui` 的 Web 控制台基础，提供简洁优雅的本地会话交互与流式渲染底座。
- **[EasyEDA Pro Extension API](https://pro.lceda.cn/)**（`@jlceda/pro-api-types`）：嘉立创 EDA 专业版提供的扩展 API、CLI 与工程自动化能力。

### 本地 RAG 开放模型与推理引擎
- **[Google EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2)** & **[onnx-community/embeddinggemma-2-ONNX](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX)**（Apache-2.0）：本地默认多语言/代码语义嵌入模型（支持 MRL 弹性截断与模块化纯文本加载）。
- **[Alibaba-NLP gte-multilingual-reranker-base](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)** & **[onnx-community/gte-multilingual-reranker-base](https://huggingface.co/onnx-community/gte-multilingual-reranker-base)**（Apache-2.0）：本地默认多语言 Cross-Encoder 重排模型。
- **[Transformers.js](https://github.com/huggingface/transformers.js)**（`@huggingface/transformers`, Apache-2.0）& **[ONNX Runtime](https://github.com/microsoft/onnxruntime)**（MIT）：让本机零 Python 依赖即可在 Node.js 进程内直接完成本地 ONNX 推理。

### 文档解析、检索与工程基础库
- **[pdf-reader-mcp](https://www.npmjs.com/package/@sylphx/pdf-reader-mcp)**（MIT）、**[PDF.js](https://github.com/mozilla/pdf.js)**（Apache-2.0）、**[pdf-lib](https://github.com/Hopding/pdf-lib)**（MIT）、**[@napi-rs/canvas](https://github.com/Brooooooklyn/canvas)**（MIT）：支撑器件数据手册的按页精读、原生 PDF 切片与白底高清渲染。
- **[open-websearch](https://www.npmjs.com/package/open-websearch)** & **[models.dev](https://models.dev/)**：支撑多引擎免 Key 联网检索与实时模型目录/多模态能力同步。
- **[Next.js](https://nextjs.org/)**、**[Bun](https://bun.sh/)**、**[Node.js (`node:sqlite`)](https://nodejs.org/)**、**[Drizzle ORM](https://orm.drizzle.team/)**、**[Zod](https://zod.dev/)**、**[Tailwind CSS](https://tailwindcss.com/)**、**[Lucide](https://lucide.dev/)**：构成全栈运行时、校验与界面基础设施。

---

## 文档与开源协议

- 详细系统架构请参阅 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。
- 欢迎通过 Issue / PR 提交建议、缺陷反馈或新增模型与工具适配！
- 本项目基于 [Apache License 2.0](./LICENSE) 开源；其中 `packages/pinion-ui` 衍生自 MIT 协议的 Pinion 项目，保留原许可声明。
