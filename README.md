# JLC(Easy) EDA-Pi Agents 🐾

> **当前版本：`v0.3.0-beta.1`**（[版本契约](./docs/VERSIONING.md)） · **参赛话题**：#嘉立创EDA AI生态热身赛
>
> **原定 `0.2.0-beta.2` 与 `0.3.0` 的全部大招已经连夜合入主线并正式定版 `v0.3.0-beta.1`：**全链路 **Bun 单运行时** + **免 Python DirectML GPU 加速** + **Electron 桌面安装包** + **块内铜皮直承** + **长会话丝滑改造**，一次端齐。
>
> 面向 **嘉立创 EDA 专业版（EasyEDA Pro）** 的多智能体 AI 硬件开发平台：**别让大模型“盲人摸象”画板子**——我们给它配了一整个分权设计院 + **40,112 行纯安全 Rust 物理铁律** + **7 个本地 ONNX 模型** + **免 `.eext` 的 `lceda-pro CLI` 直驱**，从选型读 PDF、画原理图、异形搭积木，一直干到 3D 体素布线和官方详细 DRC 验真。

[![Version](https://img.shields.io/badge/Version-0.3.0--beta.1-f59e0b)](./docs/VERSIONING.md)
[![Bun](https://img.shields.io/badge/Runtime-Bun%20%E2%89%A51.4%20%C2%B7%20Zero%20Node%20in%20Release-fbf0df?logo=bun&logoColor=black)](https://bun.sh/)
[![Desktop](https://img.shields.io/badge/Desktop-Electron%2043%20%C2%B7%20NSIS%20Setup%20%2F%20DEB-47848F?logo=electron&logoColor=white)](./packages/desktop)
[![Rust](https://img.shields.io/badge/Rust-eda--core%2040k%20LOC%20%C2%B7%200%20deps-dea584?logo=rust&logoColor=white)](./packages/eda-core)
[![EasyEDA Pro](https://img.shields.io/badge/EasyEDA%20Pro-lceda--pro%20CLI-1677FF)](https://pro.lceda.cn/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

> **免 `.eext` 扩展主线**：全链路直接靠 **`lceda-pro` CLI** 驱动嘉立创 EDA 专业版，**不用给 EDA 装任何插件**；旧 `.eext` 桥接壳已归档进 [`legacy/eext-shell/`](./legacy/eext-shell) 供考古。

---

## 30 秒看懂：既然正经 AI 也能画通，为啥还要搓这么大一坨？

实话实说，现在严肃一点的 AI 硬件工作流普遍都很严谨——一样会查数据手册、核对网表、跑官方 DRC，**真正让人抓狂的其实就两件事：图画得不够好看，而且效率太低、太烧 Token 了。**

单靠通用大模型一边算坐标、一边看截图、一边来回打补丁修 DRC，就像让一位学霸工程师**只用记事本手敲毫米坐标**来画四层板——做是能做对，但过程又慢又折磨。本项目只让大模型当包工头和审稿人，把空间直觉、几何物理和重复体力活全拆出去：

| 痛点 | 通用 AI / 纯文本 Agent 怎么熬 | 🐾 本项目怎么提速又提颜值 |
|---|---|---|
| **原理图颜值** | 能连对网表，但常常排布松散、交叉绕远，得反复微调好多轮 | **`Draft` + `Draft-Judge`** 先排好子块流向，配合 **0.1" 整数网格 A\* 布线**与实时挑刺，落笔即清爽 |
| **选型与算账效率** | 每颗料都要现翻几十页 PDF、手写公式，最坏角全靠 LLM 自己推 | **1,480 方案 + 1,477 子电路 + 64 经验卡 + 三档向量雷达**先缩圈；Rust `<0.2ms` MNA + 13 项最坏角直接算（缺容差老实报 `UNKNOWN`） |
| **LLM 看 PCB 板面** | 啃超长 JSON 或 ASCII 矩阵易看错，截原图又得来回缩放看半天 | `@napi-rs/canvas` 渲染带毫米标尺与洋红缺陷框的 **CAM 语义色块 PNG**，一眼定位在哪微调 |
| **PCB 布局与返工** | 靠 LLM 轮流挪坐标或用矩形框（AABB）占位，一改就牵一发动全身 | **Block-First 异形俄罗斯方块**：`Micro` / `Macro` 先出候选，子矩形精确咬合；**块内铜皮 4 重安检安全直承**，跨块用 2.5D 并查集只补走廊 |
| **布线与修 DRC** | 靠通用自动布线或让 LLM 逐段试错改 DRC，轮次拉爆、Token 见底 | **40,112 行纯安全 Rust**（`ROUTE3D` 禁盘中孔/无锐角、`BUS_PLAN`、`TUNE_*`）毫秒出线，同错连续 3 次自动熔断问人 |
| **上下文与协作** | 大量 API 文档与调试脚本塞满上下文，保存一下 Git 吐千行 UUID 噪声 | **库 5 三层按需召回**（22 个内置工具 + 硬隔离 JS 沙盒）+ **`.eprj3` 语义级 Git**，只看真改了哪颗料 |
| **上手环境与长会话** | 得配多套运行时或 Python 环境，长会话挂几张 3 MB 大图界面掉帧 | **零 Node + 零 Python Electron 安装包**（内置 Bun + DirectML GPU）；前端首屏 50 条窗口 + 稳定块缓存 + 大图按需拉取 |

---

## 猫猫坦白局：最新主线到底都搓出啥了？

> 诚实“烂炒”第一条：**烤熟的饼绝不藏着，还没补齐的边角也绝不硬吹。**

- ✅ **原定 `0.2.0-beta.2` & `0.3.0` 已经连夜落地进主线的功能**：
  - **Bun 单运行时统一（发版/桌面端零 Node 22 依赖）**：告别 `pnpm`，全仓切到 `bun@1.4.2`（`bun.lock` + `bunfig.toml` 隔离链接）；专门写了 [`sqliteCompat.ts`](./packages/agent-daemon/src/tools/sqliteCompat.ts) 在 Bun 下直走 `bun:sqlite`（`db.close(true)` + WAL checkpoint），治好了 Windows 下 `.db-wal` 锁死报错的祖传坑。
  - **Electron 标准桌面安装包构建链已成型**：[`electron-builder.yml`](./packages/desktop/electron-builder.yml) + 离线依赖瘦身引擎（[`prune-runtime.mjs`](./scripts/prune-runtime.mjs)）+ 自动预置 INT8 量化 RAG 模型（[`fetch-rag-models.mjs`](./scripts/fetch-rag-models.mjs)），默认打包 Windows NSIS 安装包（`*-win-x64-setup.exe`）与 Linux `.deb` / `AppImage` 并附 `SHA256SUMS.txt`；装好双击桌面图标即开，用户数据默认隔离在 `%APPDATA%\JLC EDA-Pi Agents\`。
  - **块内铜皮直承 & 2.5D 增量布线**：Stage 1 试布铜皮随块进入 Stage 2，经 [`filterSafeInheritedCopper`](./packages/agent-daemon/src/pcb/moduleBlock.ts) 四重物理校验（焊盘/孔/板框/异块铜距 + 硬禁盘中孔，按模块+网络原子保留），Stage 3 [`planIncrementalNetConnections`](./packages/agent-daemon/src/pcb/blockFirstService.ts) 用 2.5D 连通性并查集跳过已连通块内网络，只拉跨块走廊！
  - **控制台长会话丝滑改造**：首屏只渲染最近 50 条（按 50 条向前翻）、流式 Markdown 闭合块 `React.memo` 缓存（[`markdown-blocks.ts`](./packages/pinion-ui/lib/markdown-blocks.ts)）、`>= 16 KB` 大图按需二进制流拉取（[`deferred-images.ts`](./packages/pinion-ui/lib/deferred-images.ts)）外加增量事务写库，不再一刷大对话就卡死。
  - **免 Python 内置 ORT 神经推理（开箱吃 DirectML GPU）**：新增 [`ort_worker.mjs`](./packages/agent-daemon/scripts/ort_worker.mjs) 直连随包自带的 `onnxruntime-node`，在 Windows 上默认自动走 **DirectML 通用 GPU 加速（AMD / Intel / NVIDIA 全通吃）→ CPU 兜底**，再也不用用户手配 Python ORT 虚拟环境（只有硬切 NVIDIA `CUDA` 时才留着 Python `ort_worker.py` 作可选通道）。
  - **原有硬核底座全部在线**：SCH 4 角色 + PCB 3 角色全链路闭环、40,112 行 `#![forbid(unsafe_code)]` 零依赖 Rust `eda-core`、7 个本地 ONNX 神经模型、CAM 色块图、1,480 整板方案 + 1,477 子电路 + 64 避坑卡 + 22 个库 5 工具 + `.eprj3` 语义级 Git。
- 🚧 **猫猫继续老实交底的现状边界**：
  - **正式发版形态是标准桌面安装包**：目前主推 Windows NSIS 安装包（`*-setup.exe`）与 Linux `.deb` / `AppImage`（默认不再发行便携绿色版；如从源码构建可运行 `bun run release` 本地一键出包）。
  - **开发期脚本仍有 Node 身影**：最终打出的桌面安装包和纯浏览器运行包（`release/`）已经 **100% 零 Node、零 Python 依赖**；但如果你自己拉源码跑单元测试（`node --test` / `tsx`）或部分打包辅助脚本，开发机上仍建议留着 Node.js。
  - **桌面打包目标目前聚焦 Win / Linux**：`electron-builder.yml` 目前配置了 Windows（NSIS 安装包）和 Linux（`.deb` / `AppImage`），macOS 签名分发还没配。
  - **CUDA 仍需可选 Python**：开箱自带的内置 `onnxruntime-node` 已覆盖 **Windows DirectML GPU 与 CPU**；只有你想强行指定 NVIDIA **`CUDAExecutionProvider`** 时，才需要额外配一套本地 Python + `onnxruntime-gpu`（不配也能靠 DirectML / CPU 或纯确定性路径稳稳跑）。
  - **绝不越界装大师**：Rust MNA 明确是**线性小信号/瞬态**（不管压摆率削顶与磁芯饱和），沙盒色块图**绝不冒充嘉立创官方 DRC**，最终签收一律实跑官方 `detailed_drc` 和 `0` 飞线！

---

## 7 只打工猫：分权制衡，谁也别越界瞎改

通过 [Pi Coding Agent](https://github.com/earendil-works/pi) + Zod 契约 + **会话级 RBAC 令牌**，把 7 个角色按权限锁进各自工位：

```text
[原理图部 · 4 只猫]
  orchestrator (包工头) ──▶ 拆模块、翻方案库、派活（自己不准翻整本手册，也不准碰画布）
       │
       ├─▶ selection (采购) ──▶ 一次只推 1 个模块：搜料、精读 PDF、物理验算（不准碰画布）
       ├─▶ script    (画师) ──▶ 独占单画布：Draft 先验 + 0.1" A* 布线（不准偷改 BOM）
       └─▶ audit     (质检) ──▶ 查网表防漂移、收割子电路、出 pcb-brief.yaml 交接单
                                  │
                                  ▼  handoff_to_pcb 自动交棒！
[PCB 部 · 3 只猫 · Block-First]
  pcb_floorplan (总规划) ──▶ 自动转板、问 1 次板框、派人捏积木、用 Macro 宏观拼板
       │
       ├─▶ pcb_layout (积木匠) ──▶ 关在 (0,0) 沙盒打磨异形块 + 试布铜线看色块 PNG，绝对碰不到真板子
       └─▶ pcb_review (保安长) ──▶ 唯一能落盘的窄门：核对原理图 → PcbPatch 原子落盘（直承安全块内铜皮）
                                   → Rust 2.5D 增量跨块布线/铺铜/丝印 → 官方详细 DRC（同错 3 次熔断摇人！）
```

> **防烧 Token 熔断器**：`pcb_review` 修同一个官方 DRC 报错连续 3 次没进展，立刻停手把问题打包问人，绝不死循环空转烧你的 API 余额。

---

## 核心黑科技：到底搓了些啥？

### 🧱 1. Block-First 异形搭积木 + 块内铜皮直承
参考 [`docs/PCB-LEVEL3-BLOCK-FIRST.md`](./docs/PCB-LEVEL3-BLOCK-FIRST.md)，现在真正把局部和全局连成了增量闭环：
1. **Stage 1 · 各自炼块**：脱离板框在 `(0,0)` 纯局部坐标系把每个模块炼成紧致异形 `ModuleBlock`——带真实器件拼出来的 `collisionRects[]`（L 形、T 形、甚至中空环形阵 `block.circular_array`），并顺手用 Rust 试布线沉淀成 `localTracks`/`localVias`。
2. **Stage 2 · 宏观俄罗斯方块 + 铜皮四重安检**：[`Macro`](./packages/agent-assets/models/manifest.json)（`BoardFlow-HG` + Lock Inpainting）配合精确子矩形 MTV 求解器做 `0/90/180/270°` 咬合；落盘前 [`filterSafeInheritedCopper`](./packages/agent-daemon/src/pcb/moduleBlock.ts) 逐网核验板框/孔距、跨块铜距并**硬禁盘中孔**——合格的块内铜皮按 `(blockId, net)` 原子保留，有半点擦碰就整网撤回重布，绝不留断头线。
3. **Stage 3 · `PcbPatch` 窄门 + 2.5D 增量跨块拉线**：人工锁件（`PrimitiveLock` / `locked_refs`）一根汗毛不准碰；走命令组事务 + 回读校验 + LIFO 撤销栈原子落盘后，[`planIncrementalNetConnections`](./packages/agent-daemon/src/pcb/blockFirstService.ts) 用 2.5D 铜层并查集直接跳过已连通块内网络，只补跨块 MST 桥接走廊，再跑铺铜、丝印和官方详查 DRC。

### 🦀 2. 7 个本地 ONNX 神经模型 × 40,112 行纯安全 Rust
**AI 负责出点子与挑刺，纯 Rust 死死捏住最终物理否决权。**

- **6 大模型家族 · 7 个本地 ONNX**（默认内置免 Python `onnxruntime-node`：Windows DirectML GPU → CPU 自动级联；可选 Python 解锁 CUDA）：
  - **`Sense`**（`subcircuit_gnn.onnx` + `1,680` 条实板模板，**纯 Rust 零依赖推理**）：电路角色识别与退耦归属提示；
  - **`Draft` / `Draft-Judge`**：原理图排布先验 + 实时抓导线穿件、电源倒立、撞字；
  - **`Macro`**（`BoardFlow-HG`）：异构图全板引导 + 顺着人工锁件补全其余位置；
  - **`Micro` / `Micro-Judge` 双模型**：流匹配局部排布 + 均衡/铜皮双维度打分，专抓 8 类硬件丑操作（焊盘翻面、自堵地、退耦顺序倒置、电容推远、T 型残桩、挡时钟等）。
- **纯安全 Rust 计算内核 [`packages/eda-core/`](./packages/eda-core)**（`40,112` 行 Rust，`#![forbid(unsafe_code)]`，**零第三方 crate 依赖**）：
  - **`ROUTE3D`**：2-mil 3D 体素多层布线，建模真实焊盘/钻孔/线宽，**硬禁盘中孔**，消除 `< 90°` 锐角折返和锐角 Y 叉；
  - **`BUS_PLAN` / `TUNE_*`**：并行总线分层与交叉下界诊断 + 蛇形等长（内置嘉立创 `jlc_2l` / `jlc_4l_7628` / `jlc_4l_3313` / `jlc_6l_3313` 叠层延迟模型）；
  - **亚毫秒（`<0.2ms`）线性 MNA SPICE + Tier-1 13 项最坏角计算**：支持 DC / Tian 环路增益 / TR-BDF2 瞬态 / PDN `Z11` / 2-Port S 参数，**缺上下界容差绝不伪造 `PASS`**。

### 🎨 3. CAM 色块图 + 库 5 沙盒 + 知识外挂 + 语义 Git
- **CAM 级色块渲染**（[`blockVisualRenderer.ts`](./packages/agent-daemon/src/pcb/blockVisualRenderer.ts)）：专治 VLM“眼瞎”——不画 GND 蜘蛛网（深灰 `⊥` 方块替代）、NPTH 定位孔涂黑加白圈、8 色高对比网络 + 真实线宽试布铜线、碰撞和 `Micro-Judge` 缺陷甩出荧光洋红 `#FF006E` 框。
- **库 5 可执行工具 RAG**（`tool-library.db`，SQLite + FTS5）：内置 **22 个即用工具**（5 成块 + 7 Rust 布线/等长/铺铜/丝印 + 2 诊断 + 8 EasyEDA CLI 配方，并用 `{ __edaUndefined: true }` 哨兵绕过 JSON 默认参数坑）。L1→L2→L3 按需加载；Agent 现场写的 JS 脚本关在 `node:worker_threads`（64 MB 堆上限）+ `node:vm`（禁 eval/wasm）沙盒里跑通即可入库复用。
- **硬件知识外挂**：
  - [`distilled-rag-pack.json`](./packages/agent-assets/subcircuits/distilled-rag-pack.json)（`schema v4.0.0`）：从 3,286 份原始工程硬筛蒸馏出 **1,480 套整板方案 + 1,477 个子电路**（7 大域 · 28 品类）；
  - [`lessons/`](./packages/agent-assets/lessons)：**64 份规范与血泪避坑卡**（`USB-C 5.1kΩ`、`AMS1117 + MLCC ESR`、`MLCC 偏压降额` 等）；
  - **公私合一单库（`parts-memory.db`）+ 69.9 MB 不可逆 `int8` 向量种子**（[`parts-vectors-seed.db`](./packages/agent-assets/memory/parts-vectors-seed.db)）：支持 Lite / Standard（安装包自动预置 `EmbeddingGemma 2` + `GTE Reranker` INT8 模型）/ Pro 三档选型雷达。
- **丝滑控制台 & `.eprj3` 语义级 Git**（[`packages/pinion-ui/`](./packages/pinion-ui)）：首屏 50 条分页 + Markdown 稳定块缓存 + 大图延迟拉取 + 增量写库；内置 `.esch2` / `.epcb2` **语义级 Git Diff & 文件级合并**，自动过滤保存噪声并计算移动位移 `(dx, dy, dRot)`。

---

## 系统架构：猫猫设计院是怎么转起来的？

```mermaid
flowchart TD
    User["🧑‍🔧 你（甲方拍板大王）"] <--> Desktop["🖥️ Electron 43 桌面壳 & 控制台 (:49630)<br/>Next.js 16 + Bun · 双模式数据隔离 · 丝滑长会话 & 语义 Git"]
    Desktop <--> Pi["🐾 7 只打工猫 (Pi Coding Agent)<br/>SCH 4 只画原理图 + PCB 3 只搭积木"]
    Pi <--> Assets["🎒 猫猫百宝箱 (agent-assets)<br/>7 份工牌 · 64 份踩坑小本本 · 7 个 ONNX · 蒸馏双包"]
    Assets <--> Daemon["⚙️ 幕后苦力 Daemon (:49620)<br/>Bun 1.4+ (bun:sqlite) · 调度 · 沙盒 · RAG · 语义 Git"]

    subgraph Engines["苦力的四大法宝"]
        direction LR
        Rust["🦀 铁包公 Rust (eda-core)<br/>4 万行零依赖 · 3D 布线 · MNA · Sense"]
        ORT["🧠 内置 ORT 炼丹房 (onnxruntime-node)<br/>免 Python · DirectML GPU 加速 · 可选 Python CUDA"]
        CLI["🔌 lceda-pro CLI 免扩展直连<br/>不装 .eext 照样拧 EDA"]
        Mem["📚 外挂记忆 & 离线模型<br/>物料雷达 · INT8 RAG 模型 · 库 5 沙盒"]
    end

    Daemon <--> Rust
    Daemon <--> ORT
    Daemon <--> CLI
    Daemon <--> Mem
    CLI <--> EDA["📐 嘉立创 EDA 专业版 (≥ 4.1.128)<br/>真板子在这里落盘 & 跑官方 DRC"]
```

---

## 仓库户口本（Monorepo 目录结构）

```text
eda-pi-agent-monorepo/
├── packages/
│   ├── protocol/          # 📜 交通法规：跨进程暗号 & plan/circuit/PCB 的 Zod 死契约（谁越线就报错）
│   ├── eda-core/          # 🦀 铁面黑猫 Rust（40,112 行零依赖）：管 3D 布线、等长、碰撞、MNA 和 Sense 识图
│   ├── agent-daemon/      # ⚙️ 幕后大管家 (:49620)：SCH/PCB 引擎、铜皮直承、bun:sqlite 兼容、库 5 沙盒、语义 Git
│   ├── agent-assets/      # 🎒 猫猫军火库：7 只猫的工牌提示词、64 份血泪避坑卡、7 个 ONNX 权重、蒸馏双包
│   ├── pinion-ui/         # 🖥️ 老板监视器 (:49630)：基于 Pinion (MIT) 魔改，带稳定块渲染/大图按需加载/语义 Git
│   └── desktop/           # 🪟 Electron 43 桌面壳：托管双服务 + 系统托盘 + Win NSIS / Linux DEB·AppImage 安装包打包
├── scripts/               # 🚀 后勤搬砖队：全仓版本检查、离线裁剪 (prune-runtime)、RAG 拉取、桌面打包 (pack-release)
├── docs/                  # 📖 祖传武功秘籍：架构总纲、Block-First 心法、版本号铁律
├── legacy/eext-shell/     # 🪦 旧版 .eext 扩展小墓碑：纯命令行直驱上位后已光荣退休，仅留档考古
├── bunfig.toml            # 📦 Bun 隔离链接配置（防止 Electron 开发依赖污染运行包裁剪）
├── THIRD_PARTY_NOTICES.md # 🙏 抱大腿致谢名单（含 Pinion MIT）
└── package.json           # 👑 全仓老大：Bun 工作区配置 & 7 处版本号唯一说了算的真相源
```

---

## 三分钟跑起来

### 开机前先点名
- **桌面安装包用户**：只需本机安装 **嘉立创 EDA 专业版 `>= 4.1.128`**（确保 `lceda-pro` CLI 在系统 `PATH` 中）——**零 Node.js、零 Python 依赖**，安装包内置 Bun、DirectML 神经推理环境（`onnxruntime-node`）与 INT8 离线 RAG 模型，装完点桌面快捷方式即用！
- **从源码自己编译 / 跑开发测试的折腾党**：
  - **Bun** `>= 1.4`（`packageManager: bun@1.4.2`，包管理、守护进程和控制台统一靠它）
  - **Node.js** `>= 22.0`（源码开发期跑 `node --test` / 部分打包脚本时用到）
  - **可选 · Rust 工具链**（不改 `packages/eda-core` 源码的话可以不装）
  - **可选 · Python + `onnxruntime-gpu`**（默认内置 `onnxruntime-node` 已自带 DirectML GPU / CPU 推理，免装 Python；只有执意要用 NVIDIA CUDA 时才需要它）

### 方式 A：打标准桌面安装包（推荐 · 零 Node / 零 Python 依赖）
```bash
# 安装工作区与控制台依赖
bun install
cd packages/pinion-ui && bun install --frozen-lockfile && cd ../..

# 1. 一键编译并打包标准桌面安装包（内置 Bun + 裁剪依赖 + 拉取离线 RAG 模型 + Electron 安装包，输出到 release/dist/）
bun run release

# 2. 如只需免桌面壳的纯浏览器本地运行目录（输出至 release/，Windows 跑 .\start-eda-pi.ps1，macOS/Linux 跑 ./start-eda-pi.sh）
bun run release:runtime
```

### 方式 B：源码开发模式一键拉起
```bash
# 1. 装依赖，编出 protocol 和 agent-daemon
bun install
bun run build

# 2. 单独伺候控制台依赖（带独立 bun.lock）
cd packages/pinion-ui
bun install --frozen-lockfile
cd ../..

# 3. （可选）自己编译铁包公 Rust 引擎
cargo build --release --manifest-path packages/eda-core/Cargo.toml

# 4. 拉起开发服务（Daemon :49620 + Console :49630），或直接拉 Electron 桌面开发壳
bun scripts/launch-pinion.mjs
# bun run dev:desktop
```

> 进控制台后点右上角 **「设置」** 完成开机三连配，猫猫就能干活了：
> 1. **模型 & 打工猫分配**：塞进任意 OpenAI / Anthropic / Gemini / 兼容中转 Key，给 7 只猫各自指派模型和思考深度；
> 2. **神经模型（ONNX）**：默认已自动启用**内置免 Python（DirectML GPU → CPU）**，点一下「测试」即可直接开跑（想强切 CUDA 时再额外指定 Python 路径）；
> 3. **搜索、视觉与 RAG**：按需打开联网搜料、看图 OCR 与物料 RAG 档位（Lite / Standard / Pro）。

---

## 防翻车体检 & 打包一条龙

改完代码不放心？按这套组合拳把 Rust、Daemon、前端和版本号全检查一遍：

```bash
# 检查全仓 7 处版本号有没有偷偷写劈叉
bun run version:check

# 全仓 TypeScript 类型检查
bun run typecheck

# 1. 铁包公 Rust 单元测试（3D 布线 / 禁盘中孔 / 无锐角 Y 叉 / MNA / 几何）
cargo test --manifest-path packages/eda-core/Cargo.toml

# 2. Daemon 核心回归测试（Block-First、库 5 沙盒、块内铜皮直承、DFM、原理图布局、RAG）
node --test \
  packages/agent-daemon/test/eda-layout.test.mjs \
  packages/agent-daemon/test/v4-electrical-verify.test.mjs \
  packages/agent-daemon/test/v9-pcb-block-first-library5.test.mjs \
  packages/agent-daemon/test/v10-pcb-engine-upgrade.test.mjs \
  packages/agent-daemon/test/v11-unleash-weights-and-agent.test.mjs \
  packages/agent-daemon/test/v12-block-copper-inheritance.test.mjs \
  packages/agent-daemon/test/v13-builtin-ort-worker.test.mjs \
  scripts/test/publish-release.test.mjs

# 3. Web 控制台类型检查与性能/分块/角色测试
cd packages/pinion-ui
bunx tsc --noEmit
bun test test/v6-v4-roles-subsession.test.ts test/parts-memory-ui.test.ts test/v6-distilled-panel.test.ts test/perf-session-loading.test.ts test/markdown-blocks.test.ts
cd ../..

# 4. 一键编译运行时并打包标准桌面安装包（输出至 release/dist/）
bun run release
```

---

## 保命声明：不偷数据，也不乱盖你的心血

- **开源数据绝不夹带私货**：
  - 随仓附带的 [`parts-vectors-seed.db`](./packages/agent-assets/memory/parts-vectors-seed.db) 只有不可逆 256 维 `int8` 向量和系列指针，没有第三方原话描述、阶梯价或库存表；
  - 蒸馏双知识包已经过脱敏和路径清洗，零本机路径、零第三方私有元数据。
- **跨 Beta 升级 & 安装包防丢数据**：
  - 个人配置、API Key 和本地库全部被 `.gitignore` 排除；
  - **标准桌面安装版数据隔离（升级/卸载不丢家当）**：默认只有标准桌面安装版，只读程序和数百 MB 模型留在安装目录，你的 API Key、对话记录和器件记忆库统一隔离在系统 `userData`（Windows 为 `%APPDATA%\JLC EDA-Pi Agents\`，且 `deleteAppDataOnUninstall: false`），**覆盖升级甚至卸载重装都不会抹掉配置与数据**（也不在用户目录重复拷贝大体积只读模型）；
  - **本地运行包目录保护**：使用 `bun run release:runtime` 重建 `release/` 时，[`scripts/publish-release.mjs`](./scripts/publish-release.mjs) 会严格保留 `data/memory/parts-memory.db`、`release/agent/workspaces/`、`release/agent/pi-home/{auth.json,models.json,sessions/}` 与 `packages/pinion-ui/data/pinion.db` 不被覆盖。

---

## 路线图达成清单（画过的饼已全兑现）

- [x] **SCH 4 只猫闭环**：需求拆解 / PDF 精读选型 / `Draft` + 0.1" 网格画图 / 终审交接 `pcb-brief.yaml`
- [x] **双知识库 & 三档雷达**：`parts-memory.db` + 3 表向量库 + 蒸馏双包（1,480 方案 / 1,477 子模块）+ 64 份避坑卡
- [x] **PCB Block-First 3 只猫闭环**：板框协商 → 局部异形炼块（`Micro` + `Micro-Judge` + 色块预布线）→ 宏观搭积木（`Macro`）→ `PcbPatch` 原子落盘
- [x] **铁包公 Rust & 库 5 沙盒**：40,112 行纯安全 Rust（3D 体素布线 / 等长 / MNA SPICE / `Sense` GNN）+ 22 个内置工具 + 全量开放 EasyEDA CLI
- [x] **原定 `0.2.0-beta.2` · 块内铜皮直承 & 2.5D 增量布线**：Stage 1 预览铜皮经 4 重安全门禁直承入 Stage 3，Stage 3 并查集跳过块内只拉跨块走廊（[`v12`](./packages/agent-daemon/test/v12-block-copper-inheritance.test.mjs)）
- [x] **原定 `0.2.0-beta.2` · 控制台长会话丝滑改造**：首屏 50 条窗口、Markdown 稳定块 `React.memo` 缓存、大图按需二进制加载、增量事务持久化
- [x] **`0.3.0-beta.1` · Bun 单运行时统一 & 免 Python ORT & Electron 桌面安装包链**：`bun:sqlite` 兼容层 + 内置 `onnxruntime-node`（DirectML GPU 加速）+ 离线依赖瘦身 + 预置 INT8 RAG 模型 + Win NSIS / Linux DEB 桌面安装包（发版零 Node / 零 Python 依赖）

---

## 站在大佬肩膀上 & 开源协议

- **核心框架与控制台**：[Pi Coding Agent](https://github.com/earendil-works/pi)（MIT）、[Pinion](https://github.com/suyashmohan/pinion)（MIT，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）、[EasyEDA Pro API & CLI 生态](https://pro.lceda.cn/)（`@jlceda/pro-api-types`）。
- **本地 RAG 与推理**：[Google EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2)（Apache-2.0）、[Alibaba-NLP gte-multilingual-reranker-base](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)（Apache-2.0）、[Transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0）、[ONNX Runtime](https://github.com/microsoft/onnxruntime)（MIT）。
- **底层积木**：[Rust](https://www.rust-lang.org/)、[Bun](https://bun.sh/)、[Electron](https://www.electronjs.org/)、[Next.js](https://nextjs.org/)、[Drizzle ORM](https://orm.drizzle.team/)、[Zod](https://zod.dev/)、[@napi-rs/canvas](https://github.com/Brooooooklyn/canvas)、[pdf-reader-mcp](https://www.npmjs.com/package/@sylphx/pdf-reader-mcp)、[PDF.js](https://github.com/mozilla/pdf.js)、[open-websearch](https://www.npmjs.com/package/open-websearch)、[models.dev](https://models.dev/)。
- **延伸阅读**：[版本号契约](./docs/VERSIONING.md) · [系统架构](./docs/ARCHITECTURE.md) · [PCB Block-First 主路径](./docs/PCB-LEVEL3-BLOCK-FIRST.md) · [历史外围布局 IR/探针](./docs/M3A-PCB-PLACEMENT-IR.md) · [M2C 探针](./docs/M2C-PCB-PROBE.md)
- **开源许可**：[Apache License 2.0](./LICENSE)（第三方与 Pinion MIT 声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 与 [`packages/pinion-ui/LICENSE`](./packages/pinion-ui/LICENSE)）。
