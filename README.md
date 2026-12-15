# JLC(Easy) EDA-Pi Agents

> **参赛话题**：#嘉立创EDA AI生态热身赛
>
> **面向嘉立创 EDA 专业版（EasyEDA Pro）的多智能体 AI 硬件开发平台**
>
> 从需求拆解、国内官方 `pro.lceda.cn` 实时选型与数据手册精读、统一单库硬件知识与向量融合 RAG 引擎（公私合一器件参数库 / 有源无源系列雷达 / 子电路模块 / 规范与避坑经验卡），到原理图自动绘制、网表不变性回滚与电气审图，再到人工固定主件、确认外围归属的 PCB 局部摆放。

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Bun](https://img.shields.io/badge/Bun-%E2%89%A51.2-fbf0df?logo=bun&logoColor=black)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![EasyEDA Pro](https://img.shields.io/badge/EasyEDA%20Pro-JLCEDA-1677FF)](https://pro.lceda.cn/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

> **架构升级（M0）**：主线已切换为**免 `.eext` 扩展**方案——**纯 `lceda-pro` CLI** 直接驱动嘉立创 EDA 专业版，配合**跨平台 Electron 桌面端（开发中）**承载交互；原先的 `.eext` 桥接扩展已归档至 [`legacy/eext-shell/`](./legacy/eext-shell) 作为历史参考，默认构建不再包含它。

---

## 核心特性

### 1. 多角色硬件工程编排（Pi Coding Agent）
将复杂电路拆解为职责隔离的专职 Agent，全部通过强类型 Zod 协议（`plan.yaml` / `circuit.yaml`）交接，杜绝“一锅炖幻觉”；身份、工作哲学与红线直接写入角色提示词（`prompts/`），详细工艺规范与血泪避坑条款统一收口进 `lessons/`（替代旧版 `skills/` 与 `--skill`）按阶段动态召回：
- **总编排器（Orchestrator）**：利用本地系列向量雷达做低幻觉方案选型、拆解系统模块、管理任务状态机、派发独立子会话与图页 Worktree 隔离、汇总审图结论。
- **器件选型（Selection）**：调用国内官方 `pro.lceda.cn` 检索与本地结构化参数库筛选、自动下载并精读官方 PDF 数据手册（按页切片 / 渲染白底 PNG / 可选 OCR 与视觉模型自动路由），支持多步 `replace` / `append` 分块交付大模块产物。
- **原理图绘制（Script）**：基于 **0.1 inch 二维整数网格 A\* 自动布线引擎**、干线汇流、NC 引脚打叉、引脚朝向引出与碰撞避让，将蓝图稳定落盘到嘉立创 EDA 专业版画布。
- **电气审图与整理（Audit）**：执行器件与网络表比对、悬空/短路/穿线检测、按 BOM+网名挂载针对性避坑清单、自动整理布局，具备**网表不变性指纹校验与异常自动回滚**机制；审图通过（`verdict === 'pass'`）自动收割子电路模块入库。

### 2. 统一单库硬件知识与三层分级 RAG 引擎（1 SQL + 1 向量 DB + 版权合规分层）
全系统收口为 **1 个业务 SQLite（`parts-memory.db`）+ 1 个 3 表向量库（`parts-vectors.db`）**，同契约支持离线参数包差异合并、私有资产轻备份与一键切模型：
- **公私合一单库（`parts-memory.db`）统一承载四大知识域（FTS5 + Vector + RRF + Reranker `0.55` 阈值闸）**：
  1. **公私合一器件主表（`parts` + `parts_attrs` + `parts_series` + `parts_datasheet_facts`）**：
     - 同一 `lcsc_id` 下融合公有客观电参（SI 单位归一化结构化属性）与私有工程状态（`trust_level: catalog / candidate / verified / pinned`、`blacklisted`、避坑笔记、标签、引脚表、EDA Device UUID、本地手册路径与实测页码事实），选型 `finalize` 自动沉淀、审图通过自动升级为 `verified`；
     - **同契约 `ATTACH` 差异合并与轻备份**：导入外部离线参数包或团队共享 `.db` 时自动按 `fetched_at` / `param_count` 增量刷新公有电参、**绝不覆盖私有笔记与信任态**；旧版 `lcsc-catalog.db` 启动自动无损迁移并留存 `.migrated.bak`；支持 **< 1 MB 仅导出私有资产包**，换机一键回导；
  2. **向量 × 工程参数融合选型雷达（配合随包 `3.93 MB` `parts-vectors-seed.db`）**：
     - 严格按 `catalog_code` 强品类隔离（杜绝 `RT9013` LDO 串出 `9013` 三极管）；
     - 放弃脆弱前缀正则，以**全分区 0 模型 `vec-to-vec` 预存向量（< 40 ms）**为主信号，融合核心定型参数（输出电压/极性/CPU 内核/拓扑）、同封装与基础库对齐，天然打通跨厂前缀（如 `TPRT9013 ↔ RT9013`、`STM32F103 ↔ APM32F103`、`74CBTLV3257 ↔ SN74CB3Q`），并同步覆盖有源 IC 与无源阻容感工程系列（`RT0603`/`0402WGF`/`WSL2512`/`GRM`/`CL05B`/`1210POC`/`LQW15AN`/`SWPA`）；
     - **统一分级水合契约**：检索/雷达召回候选后，**前 4 位并发拉取官方 `pro.lceda.cn` 最新实时库存、阶梯价与电参**（自动 Write-Through 沉淀进本地 `parts-memory.db`），**第 5 位起无本地参数时仅输出型号名与 C 编号**（零多余请求）、**有本地参数则一块附带结构化参数与差异摘要**；
  3. **子电路模块库（`subcircuit_modules`）**：位号模板化归一化（`U$1`/`R$1`）、忽略阻容厂家差异的 `topology_hash` 去重，实例化时强制实时核验库存与价格；
  4. **规范与避坑经验库（`design_lessons`）**：支持 `guideline`（规范卡）与 `pitfall`（避坑卡），在派发任务书（Reranker ≥ `0.55` 才注入）、`search_parts`、`validateCircuitDesign`、`auditSchematic` 四个挂载点自动拦截防踩坑。
- **唯一 3 表向量库（`parts-vectors.db`）+ 三层部署档位 + GPU 加速**：
  - 彻底废除旧 `part_embeddings`，全库严格只留 **3 张表**：`embedding_spaces`、`entity_embeddings`（统一承载 `part_series` / 私有 `part` / `module` / `lesson` 四类实体）、`series_vector_refs`；切模型时通过 **1 条统一重建流水线**依次刷齐 4 类实体并**自动切换 `activeSpaceId`**。
  - **Tier 1 · Lite（随包开箱）**：仅需随包 `3.93 MB` `parts-vectors-seed.db`（5,211 个有源+无源系列不可逆 `256d int8` 向量 + C 编号指针）+ 重排模型；已知型号走 **0 模型 `vec-to-vec` 融合雷达（< 40 ms）**；
  - **Tier 2 · Standard（默认推荐）**：本地 ONNX **`EmbeddingGemma 2`（q4, 256d MRL, `int8` 默认对齐种子空间）** + **`gte-multilingual-reranker-base`**（均为 Apache 2.0，懒加载 + 5 分钟空闲自动卸载）；
  - **Tier 3 · Pro / Custom（高精度自建）**：导入本地离线参数包后，在 GUI 外接任意 OpenAI 兼容 Embedding（如 `Qwen3-Embedding-4B/8B`、SiliconFlow / OpenRouter / 智谱 / Ollama / vLLM）与 Rerank API，一键全量重建 4 类向量并自动切换推理空间；
  - **GPU 加速与 6 重防膨胀**：本地 ONNX 支持 `cpu / auto / dml (Windows DirectML 免装驱动) / cuda / coreml`（异常自动回退 CPU）；按 `space_id` 物理隔离多模型空间、FP16/Int8 量化、热字段更新不重写向量、保护 `activeSpaceId` 的 LRU 空间清理、`auto_vacuum = INCREMENTAL` 与 WAL 上限控制。

### 3. Pinion Web 控制台（Next.js 16 + Bun）
- **工程会话管理**：绑定嘉立创 EDA 工程影子目录、多子会话并行与状态监控、支持**会话节点回滚（Rewind）**与异常消息恢复。
- **统一模型选择器与工具控制**：支持按 Agent 角色分配不同模型与推理强度（`thinkingLevels`）、自动识别模型视觉/PDF 能力、多配置方案预设（`ConfigPresetsBar`）；**RAG 设置页全面复用「搜索与视觉」交互**——后台异步轻量归纳使用 `ModelPicker` + 密钥复用徽标 + 折叠高级覆盖 + 测试连接，向量/重排外接 API 支持供应商预设、可筛选模型下拉 + 远程「获取模型」、自动继承模型页密钥与连接测试，维护区收口为 **1 个统一重建按钮（4 阶段进度）+ `.db` 差异导入 / 私有备份导出 / 恢复种子向量**。
- **统一「器件库」管理面板**：告别割裂双库，单视图集成 **作用域筛选（`全部器件 / 我的常用 / 置顶 / 已验证 / 待验 / 已拉黑`）+ 12 品类 + 封装/基础库/按系列折叠 + 混合 RAG 检索**；详情页就地升/降信任态与编辑用途标签、避坑笔记、引脚表，同屏展示结构化电参、同族展开与向量融合选型雷达。

### 4. PCB 外围整理与可选 Agent 试排（M4a）

人先摆好主件，工具从当前 PCB 的焊盘网络发现直连电阻、电容，在本机计算候选位置。**人工整理无需模型或 `.eext`。** 只有点击「Agent 试排」才会将局部数据发给 Pinion 配置的脚本角色模型。

- **单选发现，框选限范围**：主件不限于 `U` 位号，连接器、开关也可以。误选已识别的板框不影响整理，不改变编辑器选区。
- **有歧义先问人**：归属页列出阻容值、主件脚号、对端和同网器件的位号与名称。共享信号的上拉、串阻等默认待定，点选后只重算预览。
- **确认前可比较**：在局部图上核对目标引脚、飞线和占用，比较推荐姿态与仅平移方案。确认后才按命令组写入并回读，支持一次撤销，不自动保存。

---

## 系统架构

项目已升级为「免 `.eext` 扩展、纯 `lceda-pro` CLI + 跨平台 Electron 桌面端（开发中）」为主线的架构：不再依赖安装在 EDA 沙箱里的扩展壳，而是由 `agent-daemon` 直接通过 `lceda-pro` 命令行驱动嘉立创 EDA 专业版完成器件放置、连线与网表回读，桌面端负责会话、设置与工程管理。旧的 `.eext` 桥接通道（`/ws/eext`）与源码仅保留在 `legacy/eext-shell/` 中作为历史参考。

```mermaid
flowchart LR
    User["硬件工程师"] <--> UI["Pinion UI Console<br/>Next.js 16 + Bun (:49630)"]
    UI <--> Desktop["Electron Desktop<br/>跨平台桌面端（开发中）"]
    UI <--> Pi["Pi Coding Agent<br/>Orchestrator / Selection / Script / Audit"]
    Pi <--> Assets["agent-assets<br/>Prompts / Lessons / Vector Seed / eda-tools"]
    Assets <--> Daemon["agent-daemon<br/>Node.js 22 (:49620)"]
    UI <-->|PCB 预览与确认| Daemon
    Daemon <--> CLI["lceda-pro CLI<br/>本地命令行驱动"]
    CLI <--> EDA["嘉立创 EDA 专业版<br/>EasyEDA Pro"]
    Daemon <--> Parts["pro.lceda.cn / Datasheet / WebSearch<br/>PDF 切片 · OCR · Vision"]
    Daemon <--> Mem["Unified 1-SQL + 1-Vector RAG<br/>parts-memory.db (Public+Private+Modules+Lessons)<br/>parts-vectors.db (3 Tables · 4 Entity Types)<br/>Lite Vec2Vec / Local ONNX (CPU/GPU) / External API"]
```

---

## Monorepo 目录结构

```text
eda-pi-agent-monorepo/
├── packages/
│   ├── protocol/          # @eda-pi/protocol: plan.yaml / circuit.yaml / 审图与状态机 Zod Schema
│   ├── agent-daemon/      # @eda-pi/agent-daemon: 本地核心守护进程 (:49620)、布线/审计/选型/RAG 引擎
│   ├── desktop/           # @eda-pi/desktop: 跨平台 Electron 桌面端（开发中）
│   ├── agent-assets/      # 角色 Prompts、规范/避坑经验卡 (lessons/)、轻量系列向量种子库与 Pi 扩展 (eda-tools)
│   └── pinion-ui/         # Pinion Web 控制台 (:49630)、API 路由、统一模型选择设置中心与单库物料/雷达 UI
├── legacy/
│   └── eext-shell/        # 已归档的 .eext 桥接扩展壳与构建脚本（历史参考，不在 pnpm workspace 内）
├── scripts/               # 启动/打包脚本、离线参数补采 (harvest-*) 与增量种子向量导出 (export-series-vectors.mjs)
├── docs/                  # 架构文档 (ARCHITECTURE.md) 与器件库设计方案 (PARTS-LIBRARY-PLAN.md)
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
# Pinion 不在 pnpm workspace 中，首次运行还要单独安装前端依赖
cd packages/pinion-ui
bun install --frozen-lockfile
cd ../..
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

启动后访问 **http://127.0.0.1:49630**。只试 PCB 外围整理可直接跳到下一节。使用 Agent 时，在右上角/侧边栏「设置」中完成：
1. **模型**：填写任意内置提供商或自定义 OpenAI / Anthropic / Gemini / Coding Plan API Key；
2. **Agent 模型**：为编排、选型、绘制、审图等角色分别指定主力模型与推理强度；
3. **搜索与视觉**：按需配置联网搜索源（支持免费免 Key 引擎或 DeepSeek/Tavily/SearXNG）、专用视觉模型或文档 OCR；
4. **物料记忆与 RAG**：支持一键切换 **Lite（随包种子向量 + 重排）** / **Standard（本地 `EmbeddingGemma 2` + `GTE Reranker`）** / **Pro（外接 Embedding / Rerank API，支持供应商预设、远程获取模型与自动复用模型页密钥）**，一键同步重建 4 类向量并自动切换推理空间，支持 `.db` 离线参数包差异合并导入与 `< 1 MB` 私有资产轻备份。

### 4. 试用 PCB 外围整理

1. 首次建议用工程副本。打开目标 PCB，把一颗主件完整放进板框，待整理的 R/C 留在板外。单选主件，或连同指定外围一起框选。
2. 点击 Pinion 顶栏 **PCB**（本机 `/pcb-layout`）。桌面端也可用 `Ctrl+Alt+P` 或托盘「PCB 外围整理」。多窗口时先核对目标窗口和 PCB 标识；选区变化后点「重新读取」。
3. 在「归属」点选应靠近当前主件的器件，在「保留」查看未参与的原因。回到「拟放」核对清单。只想看效果，直接取消即可。
4. 在「拟放」页拖动、旋转或交换器件。可选的「Agent 试排」使用脚本角色模型分析局部位号、器件值、端点、网络、相对坐标、障碍和引线。支持图像输入时附局部 PNG。核对模型的数据处理范围后再点击。可比较建议和原案，点「采纳到预览」后仍可撤销。
5. 确认时不要切页或编辑。预览两分钟过期，画布或选区变化后需重新读取。成功后可在 PCB 内按一次 `Ctrl+Z` 撤销整组。若未收到明确回执，先检查画布，不要重复提交。

**当前范围**：单一矩形板框，每批最多 24 件同面、未锁定且未编组的板外两脚 R/C。仅符合条件的正面封装可按直角旋转；不翻面，不根据电源地猜测去耦归属。丝印留待布局布线后处理。飞线是引脚关系，不是已布走线；几何预检不能替代官方 DRC/DFM。

---

## 测试与验证

```bash
# 1. 构建并运行 Daemon 核心单元测试（含四库 RAG/种子向量/Lite 雷达/无源系列、立创参数数值过滤、常用物料记忆）
pnpm run build:daemon
node --test packages/agent-daemon/test/knowledge-modules-lessons.test.mjs packages/agent-daemon/test/lcsc-catalog-radar.test.mjs packages/agent-daemon/test/parts-memory.test.mjs

# 2. Agent 资产（Prompts / Extensions）类型检查
pnpm run typecheck:assets

# 3. Pinion UI 类型检查与角色工具白名单回归测试
cd packages/pinion-ui
bunx tsc --noEmit
bun test test/roles-worktree.test.ts test/parts-memory-ui.test.ts test/m3c-pcb-layout.test.ts
cd ../..

# 4. PCB 离线用例：不启动嘉立创，不需要真实工程
pnpm eval:layout
node --test packages/agent-daemon/test/m2c-pcb-*.test.mjs packages/agent-daemon/test/m3*.test.mjs scripts/m2c-sensor/sensor.test.mjs packages/desktop/test/pcb-layout.test.mjs
```

有 `lceda-pro` 时可选：`pnpm probe:pcb --list` 查看窗口，`pnpm probe:layout --session <ID>` 只读当前 PCB 并在 `tmp/` 生成本地预览。`pnpm probe:layout:isolated` 和 `pnpm probe:layout:mixed` 则**会写入新建的隔离测试工程**，用来验证整组提交、回读和撤销。不要公开包含工程数据的快照、日志或预览。

---

## 隐私、版权与数据分层说明

- **开源数据合规分层**：
  - 随仓库与安装包分发的仅是轻量化向量种子 [packages/agent-assets/memory/parts-vectors-seed.db](./packages/agent-assets/memory/parts-vectors-seed.db)（约 `3.93 MB`，仅包含不可逆 256 维 `int8` 数学向量与系列/代表 C 编号指针，**绝不含任何立创原始描述、参数表、价格或库存**）；
  - 可选的离线参数包严格通过 `.gitignore` 排除在 Git 与开源安装包之外，可由用户在使用过程中自动 Write-Through 积累，或自行导入 `.db` 离线参数包通过 `ATTACH` 差异合并进本地 `parts-memory.db`（不覆盖私有笔记与避坑记录），并可随时导出 `< 1 MB` 私有资产轻备份。
- 所有本地运行态数据与密钥均严格排除在 Git 之外（见 `.gitignore`）：
  - `release/`（含 `pi-home/auth.json`、`models.json`、`tools-config.json`、`sessions/`、`workspaces/`、`models-cache/`、`memory/`）
  - `*.db` / `*.db-wal` / `*.db-shm`（含 `pinion.db`、`lcsc-catalog.db`、`parts-memory.db`、`parts-vectors.db`；仅例外放行 `packages/agent-assets/memory/parts-vectors-seed.db`）
  - `.eda-agent/`、`.env*`、`*.log`
- 推送远程仓库前，建议执行 `git status` 确认不包含任何私有配置或本地快照文件。

---

## 路线图（Roadmap）

- [x] 多角色 Agent 协作流（编排 / 选型 / 原理图绘制 / 审图）与图页 Worktree 隔离
- [x] 0.1 inch 整数网格 A\* 原理图自动布线、网表不变性回滚与电气审计
- [x] 国内官方 `pro.lceda.cn` 实时选型、数据手册 PDF 自动切片/渲染与多步分块 `submit_artifact`
- [x] 统一 1 SQL（`parts-memory.db` 公私合一 + 差异合并 + 私有轻备份）与 3 表向量库（`parts-vectors.db`）、向量×参数融合选型雷达、三层部署分级、GPU 加速与统一器件库 / Vision 同款模型选择器 UI
- [x] **PCB 局部摆放（M2c–M3e-1）**：画布读取、直连外围发现、人工归属、姿态比较、确认后成组写入与回读
- [ ] **PCB 语义归属**：结合原理图模块和局部连接，按需让 LLM 建议歧义器件与去耦电容的归属，位置仍由几何引擎计算
- [ ] **全板布局与走线**：模块分区、多方案对比、关键网优先与分层走线、官方 DRC/DFM 和打板资料导出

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

- PCB：[外围整理、适用范围与验收方法](./docs/M3A-PCB-PLACEMENT-IR.md) · [画布、事件、事务与 Arena 探针](./docs/M2C-PCB-PROBE.md)。
- 详细系统架构请参阅 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。
- 欢迎通过 Issue / PR 提交建议、缺陷反馈或新增模型与工具适配！
- 本项目基于 [Apache License 2.0](./LICENSE) 开源；其中 `packages/pinion-ui` 衍生自 MIT 协议的 Pinion 项目，保留原许可声明。
