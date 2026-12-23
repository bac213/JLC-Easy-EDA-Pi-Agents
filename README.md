# JLC(Easy) EDA-Pi Agents 🐾

> **当前版本：`v0.2.0-beta.1`**（[版本契约](./docs/VERSIONING.md)） · **参赛话题**：#嘉立创EDA AI生态热身赛
>
> **别再让纯文本大模型“盲人摸象”画板子了——猫猫给它配了一整个设计院，外加 40,112 行纯安全 Rust 物理铁律。**
>
> 面向 **嘉立创 EDA 专业版（EasyEDA Pro）** 的多智能体 AI 硬件开发平台：打通从需求拆解、官方 `pro.lceda.cn` 实时搜料与 PDF 手册精读、原理图自动绘制与审图，到 **PCB 异形搭积木、纯 Rust 3D 体素布线、铺铜丝印与官方详细 DRC 验真**的全链路闭环——而且**免装 `.eext` 扩展**，直接靠 `lceda-pro CLI` 实机开干。

[![Version](https://img.shields.io/badge/Version-0.2.0--beta.1-f59e0b)](./docs/VERSIONING.md)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Bun](https://img.shields.io/badge/Bun-%E2%89%A51.2-fbf0df?logo=bun&logoColor=black)](https://bun.sh/)
[![Rust](https://img.shields.io/badge/Rust-eda--core%2040k%20LOC%20%C2%B7%200%20deps-dea584?logo=rust&logoColor=white)](./packages/eda-core)
[![EasyEDA Pro](https://img.shields.io/badge/EasyEDA%20Pro-lceda--pro%20CLI-1677FF)](https://pro.lceda.cn/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

> **架构提示**：全链路已切换为 **纯 `lceda-pro` CLI** 驱动，**无需安装 `.eext` 插件**；旧扩展壳已归档在 [`legacy/eext-shell/`](./legacy/eext-shell) 吃灰供考古。

---

## 30 秒看懂：跟“大模型自己瞎画”有啥区别？

让 LLM 直接手搓电路图，基本等于把热风枪交给一个**连手册耐压都不看的实习生**。本项目的核心信念很简单：**大模型只负责当包工头和审稿人；算毫米、记引脚、做布线和拦翻车，全交给本地模型和纯 Rust 死磕。**

| 经典翻车现场 | 野路子 AI 怎么干 | 🐾 本项目怎么按住它 |
|---|---|---|
| **查芯片引脚** | 靠训练记忆瞎编，电源灌进 IO 还说“搞定了” | 实时搜 `pro.lceda.cn` 库存封装，拉官方 PDF 按页/原图精读 |
| **硬件常识坑** | 把 `USB-C CC1/CC2` 并成一颗 `5.1kΩ`（插 C-to-C 线直接罢工） | 内置 **64 份血泪经验卡**（含 34 份 `pitfall-*`）定点弹窗盯梢 |
| **电气吹牛皮** | 只看标称值就敢喊“稳了” | Rust `<0.2ms` 线性 MNA + 13 项最坏角计算，**缺容差就老实报 `UNKNOWN`** |
| **大模型眼瞎** | 给它看 ASCII 字符画 PCB，分词一漂移电阻就插进安装孔 | 用 `@napi-rs/canvas` 画带毫米标尺和洋红报警框的 **CAM 级高清色块 PNG** |
| **摆件浪费地** | 拿个大矩形（AABB）往外一框，L 形电源白白占掉半块板 | **Block-First 异形俄罗斯方块**：L/T/中空环形积木精确咬合 |
| **布线变炸弹** | 传统自动布线一顿操作盘中孔 + `<90°` 锐角分叉 | **40,112 行纯安全 Rust** `ROUTE3D`：硬禁盘中孔，消除锐角 Y 叉 |
| **Git 看天书** | EDA 随手点个保存，Diff 吐出几千行 UUID 噪声 | **`.eprj3` 语义级 Git**：滤掉保存噪声，直接看哪颗料挪了几毫米 |

---

## 猫猫坦白局：现在能干啥 & 还有啥没搓完

> 诚实“烂炒”第一条：**能跑的绝不谦虚，没做完的绝不吹牛。**

- ✅ **现在就能真刀真枪跑起来的**：
  - **SCH 4 角色 + PCB 3 角色全链路闭环**（支持自画原理图，也支持直接接手你手画的原理图进 PCB）；
  - **40,112 行 `#![forbid(unsafe_code)]`、0 外部 crate 的纯 Rust 引擎**（3D 体素布线、总线规划、嘉立创叠层蛇形等长、纳米级碰撞合法化、线性 MNA SPICE、`Sense` 图推理）；
  - **6 大模型家族 · 7 个本地 ONNX 权重**（[`manifest.json`](./packages/agent-assets/models/manifest.json)）+ **CAM 多模态色块渲染**；
  - **蒸馏双知识库**（`1,480` 方案 + `1,477` 子电路）+ **`64` 份避坑卡** + **公私合一物料向量雷达** + **`22` 个库 5 工具沙盒** + **`.eprj3` 语义级 Git 工作台**。
- 🚧 **先老实交底的现状短板（`v0.2.0-beta.1`）**：
  - **还是 Beta**：主力靠 **Web 控制台（`:49630`）+ 守护进程（`:49620`）**；[Electron 桌面壳](./packages/desktop)在写了，一键安装包还没补齐。
  - **双运行时有点重**：守护进程跑 **Node.js `>= 22`**，控制台跑 **Bun `>= 1.2`**（`0.3.0` 再研究合体）。
  - **本地前置依赖**：必须装好 **嘉立创 EDA 专业版 `>= 4.1.128`**（`lceda-pro` 在 `PATH` 里）；本地 ONNX 推理需要另配 Python `onnxruntime`（不装也能跑，但少了神经先验和 `Judge` 批斗）。
  - **块内铜皮直承排期中**：Stage 1 沙盒已经能试布真实铜宽预览线，但把块内铜皮直接带进 Stage 3 要等到 **`0.2.0-beta.2`**。
  - **绝不越界装大师**：Rust MNA 明确是**线性小信号/瞬态**（不管压摆率削顶和磁芯饱和），沙盒色块图**绝不冒充嘉立创官方 DRC**，最终签收一律实跑官方 `detailed_drc` 和 `0` 飞线！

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
       ├─▶ pcb_layout (积木匠) ──▶ 关在 (0,0) 沙盒打磨异形块 + 看色块 PNG，绝对碰不到真板子
       └─▶ pcb_review (保安长) ──▶ 唯一能落盘的窄门：核对原理图 → PcbPatch 原子落盘
                                   → Rust 3D 布线/铺铜/丝印 → 官方详细 DRC（同错 3 次熔断摇人！）
```

> **防烧 Token 熔断器**：`pcb_review` 修同一个官方 DRC 报错连续 3 次没进展，立刻停手把问题打包问人，绝不死循环空转烧你的 API 余额。

---

## 核心黑科技：到底搓了些啥？

### 🧱 1. Block-First 异形搭积木（告别假矩形 AABB）
参考 [`docs/PCB-LEVEL3-BLOCK-FIRST.md`](./docs/PCB-LEVEL3-BLOCK-FIRST.md)，整个 PCB 流程只有三步：
1. **Stage 1 · 各自炼块**：脱离板框在 `(0,0)` 纯局部坐标系把每个模块炼成紧致异形 `ModuleBlock`——带真实器件拼出来的 `collisionRects[]`（L 形、T 形，甚至能把别的模块塞进圆心的中空环形阵 `block.circular_array`！）、凹凸出线口与预布线图。
2. **Stage 2 · 宏观俄罗斯方块**：[`Macro`](./packages/agent-assets/models/manifest.json)（`BoardFlow-HG` + Lock Inpainting）配合精确子矩形 MTV 求解器，做 `0/90/180/270°` 旋转咬合、绕开安装孔和异形挖槽；你只需要拍板确认 **1 次** 整板布局。
3. **Stage 3 · `PcbPatch` 唯一窄门落盘**：人工锁定的器件（`PrimitiveLock` / `locked_refs`）一根汗毛都不许碰；走命令组事务 + 回读校验 + LIFO 一键撤销栈落盘，随后调度 Rust 引擎真布线、铺铜、理丝印并跑官方详查 DRC。

### 🦀 2. 7 个本地 ONNX 神经模型 × 40,112 行纯安全 Rust
**AI 负责出点子与挑刺，纯 Rust 死死捏住最终物理否决权。**

- **6 大模型家族 · 7 个本地 ONNX**（CPU / Windows DirectML / CUDA）：
  - **`Sense`**（`subcircuit_gnn.onnx` + `1,680` 条实板模板，**纯 Rust 零依赖推理**）：电路角色识别与退耦归属提示；
  - **`Draft` / `Draft-Judge`**：原理图排布先验 + 实时抓导线穿件、电源倒立、撞字；
  - **`Macro`**（`BoardFlow-HG`）：异构图全板引导 + 顺着人工锁件补全其余位置；
  - **`Micro` / `Micro-Judge` 双模型**：流匹配局部排布 + 均衡/铜皮双维度打分，专抓 8 类硬件丑操作（焊盘翻面、自堵地、退耦顺序倒置、电容推太远、T 型残桩、挡时钟等）。
- **纯安全 Rust 计算内核 [`packages/eda-core/`](./packages/eda-core)**（`40,112` 行 Rust，`#![forbid(unsafe_code)]`，**零第三方 crate 依赖**）：
  - **`ROUTE3D`**：2-mil 3D 体素多层布线，建模真实焊盘/钻孔/线宽，**硬禁盘中孔**，消除 `< 90°` 锐角折返和锐角 Y 叉；
  - **`BUS_PLAN` / `TUNE_*`**：并行总线分层与交叉下界诊断 + 蛇形等长（内置嘉立创 `jlc_2l` / `jlc_4l_7628` / `jlc_4l_3313` / `jlc_6l_3313` 叠层延迟模型）；
  - **亚毫秒（`<0.2ms`）线性 MNA SPICE + Tier-1 13 项最坏角计算**：支持 DC / Tian 环路增益 / TR-BDF2 瞬态 / PDN `Z11` / 2-Port S 参数，**缺上下界容差绝不伪造 `PASS`**。

### 🎨 3. 专治 VLM“眼瞎”的 CAM 色块 PNG + 库 5 工具沙盒 + 知识外挂
- **CAM 级色块渲染**（[`blockVisualRenderer.ts`](./packages/agent-daemon/src/pcb/blockVisualRenderer.ts)）：不画烦人的 GND 蜘蛛网（深灰 `⊥` 方块替代）、NPTH 定位孔涂黑加白圈、8 色高对比网络 + 真实线宽试布铜线、碰撞和 `Micro-Judge` 缺陷直接甩出荧光洋红 `#FF006E` 框！
- **库 5 可执行工具 RAG**（`tool-library.db`，SQLite + FTS5）：内置 **22 个即用工具**（5 成块 + 7 Rust 布线/等长/铺铜/丝印 + 2 诊断 + 8 EasyEDA CLI 配方，还用 `{ __edaUndefined: true }` 哨兵绕过了 JSON 默认参数坑）。L1→L2→L3 按需加载；Agent 现场写的 JS 脚本关在 `node:worker_threads`（64 MB 堆上限）+ `node:vm`（禁 eval/wasm）沙盒里跑通即可入库复用。
- **硬件知识外挂**：
  - [`distilled-rag-pack.json`](./packages/agent-assets/subcircuits/distilled-rag-pack.json)（`schema v4.0.0`）：从 3,286 份原始工程硬筛蒸馏出 **1,480 套整板方案 + 1,477 个子电路**（7 大域 · 28 品类）；
  - [`lessons/`](./packages/agent-assets/lessons)：**64 份规范与血泪避坑卡**（`USB-C 5.1kΩ`、`AMS1117 + MLCC ESR`、`MLCC 偏压降额` 等）；
  - **公私合一单库（`parts-memory.db`）+ 69.9 MB 不可逆 `int8` 向量种子**（[`parts-vectors-seed.db`](./packages/agent-assets/memory/parts-vectors-seed.db)）：支持 Lite / Standard（本地 `EmbeddingGemma 2` + `GTE Reranker`）/ Pro 三档选型雷达。
- **Web 控制台 & `.eprj3` 语义级 Git**（[`packages/pinion-ui/`](./packages/pinion-ui)）：除多子会话调度、节点回滚、蒸馏包浏览器、物料雷达外，内置 `.esch2` / `.epcb2` **语义级 Git Diff & 文件级合并**，自动过滤保存噪声并计算移动位移 `(dx, dy, dRot)`。

---

## 系统架构：猫猫设计院是怎么转起来的？

```mermaid
flowchart TD
    User["🧑‍🔧 你（甲方拍板大王）"] <--> UI["🖥️ EDA Pi agent 控制台 (:49630)<br/>Next.js 16 + Bun · 盯梢看图 & 语义 Git"]
    UI -.-> Desktop["🪟 Electron 桌面壳<br/>还在憋大招（开发中）"]
    UI <--> Pi["🐾 7 只打工猫 (Pi Coding Agent)<br/>SCH 4 只画原理图 + PCB 3 只搭积木"]
    Pi <--> Assets["🎒 猫猫百宝箱 (agent-assets)<br/>7 份工牌 · 64 份踩坑小本本 · 7 个 ONNX · 蒸馏双包"]
    Assets <--> Daemon["⚙️ 幕后苦力 Daemon (:49620)<br/>Node.js 22 · 管调度、沙盒、RAG、语义 Git"]

    subgraph Engines["苦力的四大法宝"]
        direction LR
        Rust["🦀 铁包公 Rust (eda-core)<br/>4 万行零依赖 · 3D 布线 · MNA · Sense"]
        ORT["🧠 本地炼丹房 (Python ORT)<br/>Draft · Macro · Micro · 双 Judge"]
        CLI["🔌 lceda-pro CLI 免扩展直连<br/>不装 .eext 照样拧 EDA"]
        Mem["📚 外挂记忆 & 工具库<br/>物料雷达 · 向量种子 · 库 5 沙盒"]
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
│   ├── agent-daemon/      # ⚙️ 幕后大管家 (:49620)：SCH/PCB 引擎、库 5 牢房沙盒、RAG、过滤保存噪声的语义 Git
│   ├── agent-assets/      # 🎒 猫猫军火库：7 只猫的工牌提示词、64 份血泪避坑卡、7 个 ONNX 权重、蒸馏双包
│   ├── pinion-ui/         # 🖥️ 老板监视器 (:49630)：基于 Pinion (MIT) 魔改的控制台，看图、批示、逛 RAG
│   └── desktop/           # 🪟 Electron 桌面壳：努力施工中，立志以后做到双击就起飞
├── scripts/               # 🚀 后勤搬砖队：全仓版本号对齐检查、原子打包发版、便携版一键拉起
├── docs/                  # 📖 祖传武功秘籍：架构总纲、Block-First 心法、版本号铁律
├── legacy/eext-shell/     # 🪦 旧版 .eext 扩展小墓碑：纯命令行直驱上位后已光荣退休，仅留档考古
├── THIRD_PARTY_NOTICES.md # 🙏 抱大腿致谢名单（含 Pinion MIT）
└── package.json           # 👑 全仓老大：7 处版本号唯一说了算的真相源
```

---

## 三分钟跑起来

### 开机前先点名（别少胳膊少腿）
- **Node.js** `>= 22.0`（白嫖原生 `node:sqlite` + FTS5，免折腾 C++ 编译）
- **pnpm** `>= 10`
- **Bun** `>= 1.2`（控制台目前就认它——对，现在确实得装两个运行时，忍一忍 `0.3.0` 再考虑合体）
- **嘉立创 EDA 专业版（EasyEDA Pro `>= 4.1.128`）**，记得把 `lceda-pro` CLI 塞进系统 `PATH`
- **可选 · Rust 工具链**（不改 `packages/eda-core` 源码的话可以不装）
- **可选 · Python + `onnxruntime` / `onnxruntime-directml` / `onnxruntime-gpu`**（想让 `Draft` / `Macro` / `Micro` / `Judge` 几个神经模型上场就装上；Windows 强烈建议 `onnxruntime-directml` 白嫖显卡加速）

### 方式 A：懒人试吃党（跑便携发行包）
拿到 `v0.2.0-beta.1` 便携包（或自己跑一遍 `pnpm run release` 生成 `release/`）后，在 `release/` 里敲一行：
```powershell
# Windows PowerShell
.\start-eda-pi.ps1
# 或跨平台
node .\scripts\launch.mjs
```
浏览器会自动弹开 **http://127.0.0.1:49630**，开冲。

### 方式 B：源码硬核党（开发模式从零拉起）
```bash
# 1. 装依赖，顺手把 protocol 和大管家 daemon 编出来
pnpm install
pnpm run build

# 2. 单独伺候控制台依赖（Bun 自己管自己）
cd packages/pinion-ui
bun install --frozen-lockfile
cd ../..

# 3. （可选）自己编译铁包公 Rust 引擎
cargo build --release --manifest-path packages/eda-core/Cargo.toml

# 4. 一键拉起双服务（Daemon :49620 + Console :49630）
node scripts/launch-pinion.mjs
```

> 进控制台后点右上角 **「设置」** 完成开机三连配，猫猫就能干活了：
> 1. **模型 & 打工猫分配**：塞进任意 OpenAI / Anthropic / Gemini / 兼容中转 Key，给 7 只猫各自指派模型和思考深度；
> 2. **神经模型（ONNX）**：指一下本地 Python ORT 环境与推理设备（`auto / dml / cuda / cpu`）点个测试；
> 3. **搜索、视觉与 RAG**：按需打开联网搜料、看图 OCR 与物料 RAG 档位（Lite / Standard / Pro）。

---

## 防翻车体检 & 打包一条龙

改完代码不放心？按这套组合拳把 Rust、Daemon、前端和版本号全检查一遍：

```bash
# 检查全仓 7 处版本号有没有偷偷写劈叉
pnpm run version:check

# 全仓 TypeScript 类型检查
pnpm run typecheck

# 1. 铁包公 Rust 单元测试（3D 布线 / 禁盘中孔 / 无锐角 Y 叉 / MNA / 几何）
cargo test --manifest-path packages/eda-core/Cargo.toml

# 2. Daemon 核心回归测试（Block-First、库 5 沙盒、DFM、原理图布局、RAG）
node --test \
  packages/agent-daemon/test/eda-layout.test.mjs \
  packages/agent-daemon/test/v4-electrical-verify.test.mjs \
  packages/agent-daemon/test/v9-pcb-block-first-library5.test.mjs \
  packages/agent-daemon/test/v10-pcb-engine-upgrade.test.mjs \
  packages/agent-daemon/test/v11-unleash-weights-and-agent.test.mjs \
  scripts/test/publish-release.test.mjs

# 3. Web 控制台类型检查与角色/提示词一致性测试
cd packages/pinion-ui
bunx tsc --noEmit
bun test test/v6-v4-roles-subsession.test.ts test/parts-memory-ui.test.ts test/v6-distilled-panel.test.ts
cd ../..

# 4. 原子打包便携版（生成在 release/，绝不覆盖你攒下的本地数据）
pnpm run release
```

---

## 保命声明：不偷数据，也不乱盖你的心血

- **开源数据绝不夹带私货**：
  - 随仓附带的 [`parts-vectors-seed.db`](./packages/agent-assets/memory/parts-vectors-seed.db) 只有不可逆 256 维 `int8` 向量和系列指针，没有第三方原话描述、阶梯价或库存表；
  - 蒸馏双知识包已经过脱敏和路径清洗，零本机路径、零第三方私有元数据。
- **跨 Beta 升级绝不删库跑路**：
  - 所有个人配置、API Key 和本地库都在 `.gitignore` 名单里；而且 [`scripts/publish-release.mjs`](./scripts/publish-release.mjs) 打包升级时死保下面四样运行态家当不被覆盖：
    - `data/memory/parts-memory.db`（你攒下的器件避坑私房库）
    - `release/agent/workspaces/`（工程影子目录）
    - `release/agent/pi-home/{auth.json,models.json,sessions/}`（密钥和聊天记录）
    - `packages/pinion-ui/data/pinion.db`（控制台数据库）

---

## 猫猫画的饼（已兑现 vs 正在烤）

- [x] **SCH 4 只猫闭环**：需求拆解 / PDF 精读选型 / `Draft` + 0.1" 网格画图 / 终审交接 `pcb-brief.yaml`
- [x] **双知识库 & 三档雷达**：`parts-memory.db` + 3 表向量库 + 蒸馏双包（1,480 方案 / 1,477 子模块）+ 64 份避坑卡
- [x] **PCB Block-First 3 只猫闭环**：板框协商 → 局部异形炼块（`Micro` + `Micro-Judge` + 色块预布线）→ 宏观搭积木（`Macro`）→ `PcbPatch` 原子落盘
- [x] **铁包公 Rust & 库 5 沙盒**：40,112 行纯安全 Rust（3D 体素布线 / 等长 / MNA SPICE / `Sense` GNN）+ 22 个内置工具 + 全量开放 EasyEDA CLI
- [ ] **`0.2.0-beta.2` · 块内铜皮直接继承**：把 Stage 1 沙盒试布好的块内铜皮按位姿直接带进 Stage 3，`pcb_review` 只专心修跨块走廊
- [ ] **`0.2.0-beta.2` · 控制台丝滑改造**：长会话虚拟列表、`React.memo` 隔离外加 `pinion.db` 大载荷瘦身
- [ ] **`0.3.0` · 干掉双运行时 & 桌面端安装包**：评估把 Node + Bun 合成一个运行时，并把 Electron 一键安装包补齐

---

## 站在大佬肩膀上 & 开源协议

- **核心框架与控制台**：[Pi Coding Agent](https://github.com/earendil-works/pi)（MIT）、[Pinion](https://github.com/suyashmohan/pinion)（MIT，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）、[EasyEDA Pro API & CLI 生态](https://pro.lceda.cn/)（`@jlceda/pro-api-types`）。
- **本地 RAG 与推理**：[Google EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2)（Apache-2.0）、[Alibaba-NLP gte-multilingual-reranker-base](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)（Apache-2.0）、[Transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0）、[ONNX Runtime](https://github.com/microsoft/onnxruntime)（MIT）。
- **底层积木**：[Rust](https://www.rust-lang.org/)、[Node.js (`node:sqlite`)](https://nodejs.org/)、[Bun](https://bun.sh/)、[Next.js](https://nextjs.org/)、[Drizzle ORM](https://orm.drizzle.team/)、[Zod](https://zod.dev/)、[@napi-rs/canvas](https://github.com/Brooooooklyn/canvas)、[pdf-reader-mcp](https://www.npmjs.com/package/@sylphx/pdf-reader-mcp)、[PDF.js](https://github.com/mozilla/pdf.js)、[open-websearch](https://www.npmjs.com/package/open-websearch)、[models.dev](https://models.dev/)。
- **延伸阅读**：[版本号契约](./docs/VERSIONING.md) · [系统架构](./docs/ARCHITECTURE.md) · [PCB Block-First 主路径](./docs/PCB-LEVEL3-BLOCK-FIRST.md) · [历史外围布局 IR/探针](./docs/M3A-PCB-PLACEMENT-IR.md) · [M2C 探针](./docs/M2C-PCB-PROBE.md)
- **开源许可**：[Apache License 2.0](./LICENSE)（第三方与 Pinion MIT 声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 与 [`packages/pinion-ui/LICENSE`](./packages/pinion-ui/LICENSE)）。
