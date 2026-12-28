# JLC(Easy) EDA-Pi Agents 🐾

> **当前版本：`v0.3.2-rc.2`**（[版本契约](./docs/VERSIONING.md) · [📦 下载 Windows 安装包](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases/tag/v0.3.2-rc.2)） · **参赛话题**：#嘉立创EDA AI生态热身赛
>
> **喵！别再让纯文本大模型拿着记事本手敲坐标画板子了——猫猫给它配了一整个设计院，外加 41,959 行纯安全 Rust 物理铁律、全套 Apache-2.0 纯宽松清洁底座模型，以及自带双本地向量模型的 5 大 RAG 沉淀库。**
>
> 面向 **嘉立创 EDA 专业版（EasyEDA Pro）** 的多智能体 AI 硬件开发平台：把 **8 只分权打工猫（含 S2.5 建库猫）+ 7 个 `OXME v4.0.0-apache2` 纯宽松 From-Scratch 本地 ONNX 模型 + 2 个离线 INT8 向量/重排 RAG 模型 & 5 大沉淀库 + 零第三方依赖纯安全 Rust 内核 + 3 层嘉立创 DFM & 后仿真 + 免 `.eext` 的 `lceda-pro CLI` 直驱** 拧成一条流水线——从搜料啃 PDF、现建冷门封装、画原理图、异形搭积木，一路干到 2~8 层自动叠层 3D 体素布线、微创修线、铺铜丝印、DFM/SI-PI 后仿真与官方详细 DRC 验真。

[![CI](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/actions/workflows/ci.yml/badge.svg)](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/Version-0.3.2--rc.2-f59e0b)](./docs/VERSIONING.md)
[![Bun](https://img.shields.io/badge/Runtime-Bun%20%E2%89%A51.4%20%C2%B7%20Zero%20Node%20in%20Release-fbf0df?logo=bun&logoColor=black)](https://bun.sh/)
[![Desktop](https://img.shields.io/badge/Desktop-Electron%2043%20%C2%B7%20NSIS%20Setup%20%2F%20DEB-47848F?logo=electron&logoColor=white)](./packages/desktop)
[![Rust](https://img.shields.io/badge/Rust-eda--core%2042.0k%20LOC%20%C2%B7%200%20deps-dea584?logo=rust&logoColor=white)](./packages/eda-core)
[![EasyEDA Pro](https://img.shields.io/badge/EasyEDA%20Pro-lceda--pro%20CLI-1677FF)](https://pro.lceda.cn/)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](./LICENSE)

> **免 `.eext` 扩展主线**：全链路直接靠 **`lceda-pro` CLI** 拧动嘉立创 EDA 专业版，**不用给 EDA 装任何插件**；旧 `.eext` 桥接壳已打包进 [`legacy/eext-shell/`](./legacy/eext-shell) 躺平吃灰供考古。

---

## 🐾 30 秒看懂：既然正经 AI 也能画通，为啥还要搓这么大一坨？

实话实说，现在严肃一点的 AI 硬件工作流普遍都很严谨——一样会查数据手册、核对网表、跑官方 DRC，**真正让硬件佬抓狂的其实就两件事：图画得不够好看，而且效率太低、太烧 Token 了。**

单靠通用大模型一边心算坐标、一边截大图看半天、一边来回打补丁修 DRC，就像让一位学霸工程师**只用记事本手敲毫米坐标**来画四层板——做是能做对，但过程又慢又折磨。猫猫设计院只让大模型当包工头和审稿人，把空间直觉、几何物理和重复体力活全拆出去：

| 痛点 | 通用 AI / 纯文本 Agent 怎么熬 | 🐾 本项目怎么提速又提颜值 |
|---|---|---|
| **原理图颜值** | 能连对网表，但常常排布松散、交叉绕远，得反复微调好多轮 | **`Draft` + `Draft-Judge`** 先排子块流向，在**无墙无限草稿桌**画完一键 `reflow_modules` 扩幅排齐 |
| **选型、建库与算账** | 每颗料现翻几十页 PDF、冷门/淘宝模块没封装就卡壳，最坏角全靠 LLM 硬推 | **双本地向量模型（EmbeddingGemma 2 + GTE Reranker）+ 5 大 RAG 沉淀库**先缩圈；缺封装派 **`library` 建库猫**（复用/17 类 IPC 向导/自定义封装）；Rust `<0.2ms` MNA + 13 项最坏角直接算（缺容差老实报 `UNKNOWN`） |
| **LLM 看 PCB 板面** | 啃超长 JSON 或 ASCII 矩阵易看串行，截原图又得来回缩放半天 | `@napi-rs/canvas` 渲染带毫米标尺与洋红缺陷框的 **CAM 语义色块 PNG**，一眼精准拍爪微调 |
| **PCB 布局与返工** | 靠 LLM 轮流挪坐标或用矩形框（AABB）占位，一改就牵一发动全身 | **Block-First 异形俄罗斯方块**：`Micro`/`Macro` 出候选，子矩形咬合；支持**双面贴片**与**板边外露接口贴齐/合法悬出**；**块内铜皮 4 重安检直承** |
| **布线、DFM 与后仿真** | 靠通用自动布线或让 LLM 逐段试错改 DRC，轮次拉爆、Token 见底 | **41,959 行纯安全 Rust**（`ROUTE3D` 正交阻抗/贴合槽/过孔中槽/八向颈缩、`BUS_PLAN`、`TUNE_*`）+ `route.gloss_tracks` 微创手术 + **3 层嘉立创 DFM** + **5 大 SI/PI 后仿真套件** |
| **上下文与协作** | 大量 API 文档与调试脚本塞满上下文，保存一下 Git 吐千行 UUID 噪声 | **库 5 三层按需召回**（28 个内置工具 + 硬隔离 JS 沙盒）+ **`.eprj3` 语义级 Git** + **项目审计面板 & `cotGuard` 熔断** |
| **上手环境与长会话** | 得配多套运行时或 Python 环境，长会话挂几张 3 MB 大图界面掉帧 | **零 Node + 零 Python Electron 安装包**（内置 Bun + DirectML GPU）；前端首屏 50 条窗口 + 稳定块缓存 + 大图按需拉取 |

---

## 📦 猫猫坦白局：`v0.3.2-rc.2` 都攒了些啥真本事？

> 猫猫守则第一条：**能跑的绝不藏着掖着，还没补齐的边角也绝不硬吹。**

- ✅ **`v0.3.2-rc.2` 候选发行版重磅上新**：
  - **3 层嘉立创 DFM 制造性检查（`eda_pcb_dfm_check`）**：新增 [`jlcOrderDfmCore.ts`](./packages/agent-daemon/src/pcb/jlcOrderDfmCore.ts) 与 [`pcbDfmService.ts`](./packages/agent-daemon/src/pcb/pcbDfmService.ts)（改编自 Apache-2.0 官方开源扩展 [`easyeda/eext-jlc-order-dfm-checker`](https://github.com/easyeda/eext-jlc-order-dfm-checker)，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）。L1 官方 `eda.pcb_Dfm` 探针 + L2 无头确定性跑齐 **18 项 PCB DFM + 7 项 SMT DFM + 4 项本地 `jlc-dfm` 校准补强项**（禁盘中孔 / 锐角残桩 / 铜距板边 / 贴装与 IPC-2152，含加价触发器与 `live_micro` / `sandbox_repack` 修单分组）+ L3 自动探测本地 `dfmapp.exe`。
  - **5 大纯安全 Rust PCB 后仿真与 SI/PI 物理套件（`eda_pcb_simulate`）**：新增 [`pcbSimulateService.ts`](./packages/agent-daemon/src/pcb/pcbSimulateService.ts) 与 [`eda-core-cli.rs`](./packages/eda-core/src/bin/eda-core-cli.rs) `+770` 行扩展（Rust 总量达 **`41,959` 行 / `20` 文件**），覆盖 `dc_ir_drop`（真实铜皮压降与 IPC-2152 温升）、`impedance_crosstalk`（Hammerstad-Jensen `Z0`/`Zdiff` 与 NEXT 串扰）、`si_pi_geometry`（R2/R3/R4/R5/R7/R8）、`pdn_ac` 与 `signal_channel`（版图后 RLC 寄生提取 → Rust `mna_spice`），全程只读零改动。
  - **提纯 PCB 3 角色分工（严格“审改分离”）**：`pcb_floorplan` 统一接管实板布线、铺铜、丝印与微创修线落盘权限；`pcb_review` 提纯为**只审不改**独立门禁（专管 `eda_pcb_dfm_check`、`eda_pcb_simulate`、官方 DRC/飞线核验与缺陷单打回，HTTP RBAC 对所有微操路由硬拦 `403`）。
  - **重新编译并上架 `v0.3.2-rc.2` Windows `.exe` 安装包与 `SHA256SUMS.txt`**。
- ✅ **`v0.3.2-rc.1` / `beta.2` 合入的硬核升级**：
  - **Windows `.exe` 预编译安装包恢复上架**：内置 Bun 1.4.2 + `onnxruntime-node`（DirectML GPU → CPU）+ 全套 `OXME v4.0.0-apache2` 权重 + 双离线 INT8 向量/重排 RAG 模型 + Rust `eda-core-cli` + [`models/THIRD_PARTY_NOTICES.md`](./packages/agent-assets/models/THIRD_PARTY_NOTICES.md)，**零 Node、零 Python、双击即用**，并附 `SHA256SUMS.txt` 校验。
  - **第 8 只打工猫 `library`（S2.5 器件与封装建库专员）**：新增 [`library.md`](./packages/agent-assets/prompts/library.md)、[`edaLibraryBuildService.ts`](./packages/agent-daemon/src/tools/edaLibraryBuildService.ts) 与协议 `CustomDeviceSpecSchema`；支持 A 类芯片/连接器（原厂 PDF 唯一真源）与 B 类淘宝小模块（`web_search(mode="module")` + 对接封装）双轨建库，封装走 **Tier 1 复用系统 JEDEC 封装 → Tier 2 原生 17 类 IPC 向导 → Tier 3 自定义封装（`0.127 mm` 焊盘净距/焊环硬校验）**，自动输出双渲染图自检并原子回填 `circuit.yaml`（严格 RBAC，不碰原理图与 PCB 画布）。
  - **蒸馏 RAG `schema v4.1.0` 统计兼容修复**：[`server.ts`](./packages/agent-daemon/src/server.ts) 兼容 `schemes_retained` / `submodules_retained` 扁平字段，健康探针正确汇报 `560` / `560`（`v6-agent-identity-rbac` 恢复 12/12 全绿）。
- ✅ **`v0.3.2-beta.2` 合入的硬核升级**：
  - **知识与搜索大进化**：新增 [`recurring-pitfalls.json`](./packages/agent-assets/subcircuits/recurring-pitfalls.json)（`1,500` 条跨项目高频缺陷雷达）、`project_schemes`（`250` 个整板参考工程）、`distilled-rag-pack.json` 升级至纯宽松 `Apache-2.0` **`schema v4.1.0`**（`560` 方案 + `560` 子模块 + `250` 工程）；[`searchProvider.ts`](./packages/agent-daemon/src/tools/searchProvider.ts) 升级多引擎意图路由（Gemini Google Search Grounding / 博查富摘要 / Serper / 智谱自动降级 + 登录墙拦截）。
  - **SCH 跨块沙盒与 `cotGuard` 防抽风**：[`schBlockSandbox.ts`](./packages/agent-daemon/src/tools/schBlockSandbox.ts) 新增只读跨块锚点对齐与 T1/T5 反馈修复；新增 [`cotGuard.ts`](./packages/agent-assets/extensions/eda-tools/cotGuard.ts) 全局 32k 思维链熔断、`AgentModelsSection` 4 档 CoT 控制、[`cotPlan.ts`](./packages/pinion-ui/lib/cotPlan.ts) `<cot_plan>` 折叠渲染，以及全新 **项目审计分析面板** [`ProjectAuditSection.tsx`](./packages/pinion-ui/components/ProjectAuditSection.tsx)（Token / 缓存命中 / 工具错误 / 熔断事件统计）。
- ✅ **`v0.3.2-beta.1` 及更早延续下来的硬家当**：
  - **全新 `OXME v4.0.0-apache2` 纯宽松清洁底座（Apache-2.0）**：全部 **7 个 From-Scratch 本地 ONNX 模型**（`Sense v3`、`Draft v3.5` [`oxme.draft.v2`, 52 维输入]、`Draft-Judge v4`、`Macro v2.5`、`Micro v4.2`、`Micro-Judge v4 Balanced / Copper`）与 **`1,680` 条纯宽松 PGIX 模板**（覆盖 `945` 个唯一开源仓库，`0` copyleft），训练自 `3,682` 个宽松开源硬件仓库 / `5,967` 块板卡，完整 SPDX 台账见 [`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](./packages/agent-assets/models/THIRD_PARTY_NOTICES.md)。
  - **Rust `ROUTE3D` 正交走线大进化**（`41,959` 行 / `20` 文件）：正交阻抗抑制长斜劈线、平行贴合槽、过孔阵列中槽直穿、Steiner 直连过孔中心、`100 mm` 板 `4 mil` / `58 mm` 板 `2 mil` 自适应网格、八向颈缩逃逸；配合 [`pcbTrackMicroOps.ts`](./packages/agent-daemon/src/pcb/pcbTrackMicroOps.ts) 微创手术三件套（`route.gloss_tracks`、`route.ripup_nets`、`via.nudge_off_pad`）、2~8 层自动叠层、双面贴片、外露接口贴齐/悬出与 `bottleneckAnalyzer`。
- 🚧 **猫猫老实交底的现状边界**：
  - **仍是 RC 候选预发行版（`Pre-release`）**：欢迎下载 `.exe` 实测并提 Issue；待多轮真实工程验证后切正式 `0.3.2`。
  - **源码开发期只需准备 Bun `>= 1.4`（CI 全程零 Node.js 22 依赖）**：脚本与测试已全面迁至纯 Bun / `bun test` 并移除 `tsx`（第三方 CLI 如 `tsc`/`electron`/`electron-builder` 仍遵循通用约定）；桌面打包目标聚焦 Win / Linux，macOS 签名分发还没配；NVIDIA **CUDA** 仍需可选自配本地 Python + `onnxruntime-gpu`（不配也能靠内置 DirectML / CPU 跑全部本地 ONNX 模型）。
  - **绝不越界装大师**：Rust MNA 明确是**线性小信号/瞬态**（不管压摆率削顶与磁芯饱和），沙盒色块图**绝不冒充嘉立创官方 DRC**，最终签收一律实跑官方 `detailed_drc` 和 `0` 飞线！

---

## 🐱 8 只打工猫花名册：分权制衡，谁也别越界瞎挠

通过 [Pi Coding Agent](https://github.com/earendil-works/pi) + Zod 契约 + **会话级 RBAC 令牌**，把 8 只猫按权限锁进各自猫窝：

```text
[原理图与建库部 · 5 只猫]
  orchestrator (包工头猫) ──▶ 电源树先行、按最小割拆页、翻 5 大 RAG 库派活（不准碰画布）
       │
       ├─▶ selection (采购猫 · S2) ──▶ 一次只推 1 个模块：搜料、精读 PDF、物理验算（不准碰画布）
       ├─▶ library   (建库猫 · S2.5) ─▶ 遇冷门料/淘宝模块按需介入：PDF/模块真源 + 3 级封装降级 + 双渲染图自检
       │                                → 原子回填 UUID 进 circuit.yaml（绝不碰原理图与 PCB 画布！）
       ├─▶ script    (画师猫 · S3) ──▶ 独占单画布：无墙草稿桌 + 跨块只读锚点 + Draft + reflow_modules 一键排齐
       └─▶ audit     (质检猫 · S4) ──▶ 查网表防漂移、收割子电路入库 3、出 pcb-brief.yaml 交接单
                                  │
                                  ▼  handoff_to_pcb 自动交棒！
[PCB 部 · 3 只猫 · Block-First]
  pcb_floorplan (总规划猫) ──▶ 转板、板框/叠层/贴片面协商、钉外露接口、Macro 拼板
                                → 统一接管实板 2.5D 跨块布线、铺铜、丝印与微创修线落盘
       │
       ├─▶ pcb_layout (积木匠猫) ──▶ 关在 (0,0) 沙盒打磨异形块 + 试布铜线看色块 PNG，绝对碰不到真板子
       └─▶ pcb_review (独立质检) ──▶ 严格只审不改：DFM 制造性检查 + 5 大 SI/PI 后仿真
                                    → 官方详细 DRC / 飞线验真（缺陷打回 floorplan，同错 3 次熔断摇人！）
```

> **双重防烧 Token 熔断器**：`pcb_review` 修同一个官方 DRC 报错连续 3 次没进展立刻摇人；[`cotGuard.ts`](./packages/agent-assets/extensions/eda-tools/cotGuard.ts) 在思考链飙到 `32k` 时自动熔断重跑/止损，避免模型空转烧干 API 余额。

---

## 🧰 三大猫爪黑科技：到底搓了些啥？

### 🧱 1. Block-First 异形搭积木 + 双面贴片 + 块内铜皮直承
参考 [`docs/PCB-LEVEL3-BLOCK-FIRST.md`](./docs/PCB-LEVEL3-BLOCK-FIRST.md)，局部和全局彻底接成了增量闭环：
1. **Stage 1 · 各自炼块**：脱离板框在 `(0,0)` 纯局部坐标系把每个模块炼成紧致异形 `ModuleBlock`——带真实器件拼出来的 `collisionRects[]`（L 形、T 形、中空环形阵 `block.circular_array`），支持 `default_layer: 1|2` 或 `double_sided` 自动背面翻放小阻容，并顺手用 Rust 试布线沉淀 `localTracks`/`localVias`。
2. **Stage 2 · 宏观俄罗斯方块 + 外露接口先钉边 + 铜皮安检**：先按 `pitfall-pcb-edge-connector-flush-orientation` 把 USB-C/耳机座/TF 卡槽/板载天线精准钉在板边（允许外壳贴齐或合法悬出），再用 [`Macro`](./packages/agent-assets/models/manifest.json)（`BoardFlow-HG` + Lock Inpainting）做精确子矩形咬合；落盘前 [`filterSafeInheritedCopper`](./packages/agent-daemon/src/pcb/moduleBlock.ts) 逐网核验板框/孔距、跨块铜距并**硬禁盘中孔**——合格块内铜皮原子保留，擦碰即整网重布。
3. **Stage 3 · `PcbPatch` 窄门 + 2.5D 增量跨块拉线**：人工锁件（`PrimitiveLock` / `locked_refs`）一根猫毛都不准碰；事务落盘并回读校验后，[`planIncrementalNetConnections`](./packages/agent-daemon/src/pcb/blockFirstService.ts) 用 2.5D 并查集跳过已连通块内网络，只补跨块 MST 桥接走廊，再跑铺铜、丝印和官方详查 DRC。

### 🦀 2. 7 个 Apache-2.0 本地 ONNX 模型（`OXME v4.0.0-apache2`）× 41,959 行纯安全 Rust
**AI 负责出点子与挑刺，纯 Rust 死死捏住最终物理否决权。**

- **6 大模型家族 · 7 个纯宽松 Apache-2.0 From-Scratch ONNX 模型**（训练自 `3,682` 个已核验宽松开源硬件仓库 / `5,967` 块板卡，`0` copyleft，完整归属台账见 [`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](./packages/agent-assets/models/THIRD_PARTY_NOTICES.md)；内置免 Python `onnxruntime-node`：Windows DirectML GPU → CPU 自动级联，可选 Python 解锁 CUDA）：
  - **`Sense v3`**（`subcircuit_gnn.onnx` + `1,680` 条纯宽松 PGIX 模板，**纯 Rust 零依赖推理**）：电路角色识别与退耦归属提示；
  - **`Draft v3.5` / `Draft-Judge v4`**（`oxme.draft.v2` 52 维输入）：原理图排布先验 + 实时抓导线穿件、电源倒立、撞字；
  - **`Macro v2.5`**（`BoardFlow-HG`）：异构图全板引导 + 顺着人工锁件补全其余位置；
  - **`Micro v4.2` / `Micro-Judge v4` 双模型**：流匹配局部排布 + 均衡/铜皮双维度打分，专抓 8 类硬件丑操作（焊盘翻面、自堵地、退耦顺序倒置、电容推远、T 型残桩、挡时钟等）。
- **纯安全 Rust 计算内核 [`packages/eda-core/`](./packages/eda-core)**（`41,959` 行 Rust，`#![forbid(unsafe_code)]`，**零第三方 crate 依赖**）：
  - **`ROUTE3D`**：`2~8` 层自动叠层体素布线（`100 mm` 板 `4 mil` / `58 mm` 板 `2 mil` 网格），**硬禁盘中孔**，带正交阻抗、平行贴合槽、过孔阵列中槽直穿、Steiner 直连过孔中心、消除 `< 90°` 锐角折返与锐角 Y 叉，并支持**粗电源线八向颈缩逃出细间距焊盘**；
  - **`BUS_PLAN` / `TUNE_*`**：并行总线分层与交叉下界诊断 + 蛇形等长（内置嘉立创 `jlc_2l` / `jlc_4l_7628` / `jlc_4l_3313` / `jlc_6l_3313` 叠层延迟模型）；
  - **亚毫秒（`<0.2ms`）线性 MNA SPICE + Tier-1 13 项最坏角计算**：支持 DC / Tian 环路增益 / TR-BDF2 瞬态 / PDN `Z11` / 2-Port S 参数，**缺上下界容差绝不伪造 `PASS`**。

### 🧠 3. 双本地向量模型 + 5 大 RAG 沉淀库：越画越熟的硬件记忆外挂

很多工具把 RAG 当个小配角藏在角落里——在猫猫设计院，**“本地双 INT8 向量引擎 + 5 座分层沉淀库”才是让 8 只猫不瞎猜、不踩重复坑、不爆上下文的核心底座。**

#### ① 离线预置双 INT8 向量 & 重排模型（[`fetch-rag-models.mjs`](./scripts/fetch-rag-models.mjs)，全部 Apache-2.0）
桌面安装包已默认离线预置两颗 **Q8/INT8 量化纯文本模型**（零外网即可本地混合检索，并自动省掉用不到的音视频编码器）：
- **向量嵌入 · [`google/embeddinggemma-2`](https://huggingface.co/google/embeddinggemma-2)**（`onnx-community/embeddinggemma-2-ONNX`，`q8/int8`，**`256` 维**，与随仓 `69.9 MB` 向量种子空间严格对齐）
- **语义精排 · [`Alibaba-NLP/gte-multilingual-reranker-base`](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)**（`onnx-community`，`q8/int8`，CPU AVX/VNNI 友好）

**检索流水线**：`Lexical / FTS5 词法初筛` → `EmbeddingGemma 2 向量召回` → **`RRF (k=60)` 融合排序** → **`GTE Reranker` Sigmoid 精排闸门**（默认阈值 **`0.55`**，不达标宁可返回 0 条绝不凑数；缺失模型时自动优雅降级不崩流程）。控制台支持 **Lite / Standard / Pro** 三档选型雷达自由切换。

#### ② 5 大 RAG 沉淀库（公私分离 · 分层演进 · 按需召回）

| 编号 | 沉淀库 | 存储载体 / 规模 | 干嘛用（越画越强） |
|---|---|---|---|
| **库 1** | **私有物料记忆库** | `parts-memory.db`（`parts_memory` / `lcsc_datasheet_facts`） | 沉淀你用过的 `verified` / `board_proven` 常用料、原厂 PDF 实读参数与**单料避坑笔记**，下次选型优先复用 |
| **库 2** | **公开器件目录 & 系列雷达** | `parts-memory.db`（`parts_series`）+ `parts-vectors.db`（仅 3 张表）+ 随仓 `69.9 MB` 不可逆 `int8` [`parts-vectors-seed.db`](./packages/agent-assets/memory/parts-vectors-seed.db) | 按 `catalog_code` 品类**强分区隔离**，搜“高耐压低 Iq 降压”直接跨厂召回同类替代系列 C 编号 |
| **库 3** | **子电路与整板方案库** | `subcircuitStore.ts` + [`seed-modules.json`](./packages/agent-assets/subcircuits/seed-modules.json)（**`506`** 条种子模块）+ 纯宽松 Apache-2.0 [`distilled-rag-pack.json`](./packages/agent-assets/subcircuits/distilled-rag-pack.json)（`schema v4.1.0`） | 从 `1,158` 份有效工程 / `9,123` 子电路硬筛蒸馏 **`560` 套方案 + `560` 个子模块 + `250` 个整板参考工程**（7 大域 · 28 品类），`audit` 验收通过还会自动收割新模块入库 |
| **库 4** | **统一经验与规范库** | `lessonSkillStore.ts` + [`lessons/`](./packages/agent-assets/lessons)（**`65`** 份规范/经验卡，含 **`35`** 份 `pitfall-*`）+ [`recurring-pitfalls.json`](./packages/agent-assets/subcircuits/recurring-pitfalls.json)（**`1,500`** 条跨项目高频缺陷） | 按阶段与网络硬锚点精准盯梢（如板边外露接口朝向、`USB-C 5.1kΩ`、`AMS1117 + MLCC ESR`、MLCC 偏压降额），支持采纳/反悔闭环统计 |
| **库 5** | **可执行工具库** | `tool-library.db`（SQLite + FTS5） | L1→L2→L3 按需召回 **`28`** 个内置工具（`5` 成块 + `11` Rust 布线/过孔/微创修线/等长/铺铜/丝印 + `3` 诊断 + `9` EasyEDA CLI 配方，并用 `{ __edaUndefined: true }` 哨兵绕过 JSON 默认参数坑）；Agent 自写 JS 关进 `node:worker_threads`（64 MB 堆）+ `node:vm` 沙盒跑通即可入库复用 |

### 🎨 4. CAM 色块图 + 丝滑长会话 & 语义 Git
- **CAM 级色块渲染**（[`blockVisualRenderer.ts`](./packages/agent-daemon/src/pcb/blockVisualRenderer.ts)）：专治 VLM“眼瞎”——不画 GND 蜘蛛网（深灰 `⊥` 方块替代）、NPTH 定位孔涂黑加白圈、8 色高对比网络 + 真实线宽试布铜线、碰撞和 `Micro-Judge` 缺陷甩出荧光洋红 `#FF006E` 框。
- **丝滑控制台、项目审计 & `.eprj3` 语义级 Git**（[`packages/pinion-ui/`](./packages/pinion-ui)）：首屏 50 条分页 + Markdown 稳定块缓存 + 大图延迟拉取 + 增量写库；内置 [`ProjectAuditSection.tsx`](./packages/pinion-ui/components/ProjectAuditSection.tsx) 审计面板（Token / 缓存命中率 / 工具硬软报错 / 熔断事件）与 `<cot_plan>` 折叠气泡；`.esch2` / `.epcb2` **语义级 Git Diff & 文件级合并**自动过滤保存噪声并计算移动位移 `(dx, dy, dRot)`。

---

## 🏗️ 系统架构：猫猫设计院是怎么转起来的？

```mermaid
flowchart TD
    User["🧑‍🔧 你（甲方拍板大王）"] <--> Desktop["🖥️ Electron 43 桌面壳 & 控制台 (:49630)<br/>Next.js 16 + Bun · 数据隔离 · 丝滑长会话 & 语义 Git"]
    Desktop <--> Pi["🐾 8 只打工猫 (Pi Coding Agent)<br/>SCH+建库 5 只 + PCB 3 只搭积木"]
    Pi <--> Assets["🎒 猫猫百宝箱 (agent-assets)<br/>8 份工牌 · 65 份避坑卡 · 1,500 高频缺陷 · 7 个 Apache-2.0 ONNX · 蒸馏包"]
    Assets <--> Daemon["⚙️ 幕后苦力 Daemon (:49620)<br/>Bun 1.4+ (bun:sqlite) · 调度 · 沙盒 · 5 大 RAG · 语义 Git"]

    subgraph Engines["苦力的四大法宝"]
        direction LR
        Rust["🦀 铁包公 Rust (eda-core)<br/>42.0k 行零依赖 · 3D 布线 · SI/PI · MNA · Sense v3"]
        ORT["🧠 内置 ORT 炼丹房 (onnxruntime-node)<br/>免 Python · DirectML GPU 加速 · 可选 Python CUDA"]
        CLI["🔌 lceda-pro CLI 免扩展直连<br/>不装 .eext 照样拧 EDA"]
        Mem["📚 双向量模型 + 5 大 RAG 库<br/>EmbeddingGemma 2 + GTE Reranker · 库 1~5"]
    end

    Daemon <--> Rust
    Daemon <--> ORT
    Daemon <--> CLI
    Daemon <--> Mem
    CLI <--> EDA["📐 嘉立创 EDA 专业版 (≥ 4.1.128)<br/>真板子在这里落盘 & 跑官方 DRC"]
```

---

## 📖 仓库户口本（Monorepo 目录结构）

```text
eda-pi-agent-monorepo/
├── packages/
│   ├── protocol/          # 📜 交通法规：跨进程暗号 & plan/circuit/PCB 的 Zod 死契约（含 assembly_sides）
│   ├── eda-core/          # 🦀 铁面黑猫 Rust（41,959 行零依赖）：正交 3D 颈缩布线、等长、碰撞、SI/PI、MNA 和 Sense v3 识图
│   ├── agent-daemon/      # ⚙️ 幕后大管家 (:49620)：SCH/PCB 引擎、微创修线、铜皮直承、bun:sqlite 兼容、库 5 沙盒、语义 Git
│   ├── agent-assets/      # 🎒 猫猫军火库：8 只猫工牌提示词、65 份避坑卡、1,500 高频缺陷、7 个 Apache-2.0 ONNX + 3,682 仓归属台账、蒸馏包
│   ├── pinion-ui/         # 🖥️ 老板监视器 (:49630)：基于 Pinion (MIT) 魔改，带稳定块渲染/项目审计/CoT 折叠/语义 Git
│   └── desktop/           # 🪟 Electron 43 桌面壳：托管双服务 + 系统托盘 + Win NSIS / Linux DEB·AppImage 安装包打包
├── scripts/               # 🚀 后勤搬砖队：全仓版本检查、离线裁剪 (prune-runtime)、RAG 拉取、桌面打包 (pack-release)
├── docs/                  # 📖 祖传武功秘籍：架构总纲、Block-First 心法、版本号铁律
├── legacy/eext-shell/     # 🪦 旧版 .eext 扩展小墓碑：纯命令行直驱上位后已光荣退休，仅留档考古
├── bunfig.toml            # 📦 Bun 隔离链接配置（防止 Electron 开发依赖污染运行包裁剪）
├── THIRD_PARTY_NOTICES.md # 🙏 抱大腿致谢名单（含 Pinion MIT）
└── package.json           # 👑 全仓老大：Bun 工作区配置 & 7 处版本号唯一说了算的真相源
```

---

## 🚀 三分钟跑起来

### 开机前先点名
- **直接装桌面版的用户（推荐）**：只需本机安装 **嘉立创 EDA 专业版 `>= 4.1.128`**（确保 `lceda-pro` CLI 在系统 `PATH` 中）——**不用装 Node.js、不用装 Bun、也不用装 Python**，安装包全给你塞齐了！
- **从源码自己编译 / 跑开发测试的折腾党**：
  - **Bun** `>= 1.4`（`packageManager: bun@1.4.2`，包管理、脚本、守护进程、控制台与测试统一靠它，**CI 全程零 Node.js 依赖**）
  - **可选 · Rust 工具链**（不改 `packages/eda-core` 源码的话可以不装）
  - **可选 · Python + `onnxruntime-gpu`**（默认内置 `onnxruntime-node` 已自带 DirectML GPU / CPU 推理，免装 Python；只有执意要用 NVIDIA CUDA 时才需要它）

### 方式 A：直接下载预编译桌面安装包（推荐 · 零环境折腾）
1. 前往 [**`v0.3.2-rc.2` Release 页面**](https://github.com/bac213/JLC-Easy-EDA-Pi-Agents/releases/tag/v0.3.2-rc.2) 下载 `JLC-EDA-Pi-Agents-0.3.2-rc.2-win-x64-setup.exe` 与 `SHA256SUMS.txt`；
2. （可选）校验安装包完整性（Windows PowerShell）：
   ```powershell
   Get-FileHash .\JLC-EDA-Pi-Agents-0.3.2-rc.2-win-x64-setup.exe -Algorithm SHA256
   Get-Content .\SHA256SUMS.txt
   ```
3. 双击安装启动即可——**内置 Bun、`onnxruntime-node`（DirectML GPU → CPU）、7 个 `OXME v4.0.0-apache2` 神经模型、2 个离线 INT8 向量/重排 RAG 模型、`eda-core-cli` 与全部 SPDX 许可台账**，只需本机装好嘉立创 EDA 专业版 `>= 4.1.128`。

### 方式 B：从源码自己打桌面安装包（或纯浏览器运行目录）
```bash
# 安装工作区与控制台依赖
bun install
cd packages/pinion-ui && bun install --frozen-lockfile && cd ../..

# 1. 一键编译并打包标准桌面安装包（内置 Bun + 裁剪依赖 + 拉取离线 RAG 模型 + Electron 安装包，输出到 release/dist/）
bun run release

# 2. 如只需免桌面壳的纯浏览器本地运行目录（输出至 release/，Windows 跑 .\start-eda-pi.ps1，macOS/Linux 跑 ./start-eda-pi.sh）
bun run release:runtime
```

### 方式 C：源码开发模式一键拉起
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
> 1. **模型 & 打工猫分配**：塞进任意 OpenAI / Anthropic / Gemini / 兼容中转 Key，给 **8 只猫**（含 S2.5 建库猫 `library`）各自指派模型、思考深度与 4 档 CoT 控制；
> 2. **神经模型（ONNX）**：默认已自动启用**内置免 Python（DirectML GPU → CPU）**，点一下「测试」即可直接开跑（想强切 CUDA 时再额外指定 Python 路径）；
> 3. **搜索、视觉与 RAG**：按需打开联网搜料、看图 OCR 与物料 RAG 档位（Lite / Standard / Pro）。

---

## 🧪 猫猫防翻车体检 & 打包一条龙

改完代码不放心？按这套组合拳把 Rust、Daemon、前端和版本号全检查一遍：

```bash
# 检查全仓 7 处版本号有没有偷偷写劈叉
bun run version:check

# 全仓 TypeScript 类型检查
bun run typecheck

# 1. 铁包公 Rust 单元测试（3D 布线 / 禁盘中孔 / 八向颈缩出线 / 无锐角 Y 叉 / MNA / 几何）
cargo test --manifest-path packages/eda-core/Cargo.toml

# 2. Daemon 核心回归测试（纯 Bun 运行，含 Block-First、库 5 沙盒、DFM/后仿真、铜皮直承、SCH/PCB 回归与内置 ORT）
bun test --timeout 60000 \
  packages/agent-daemon/test/library-builder.test.mjs \
  packages/agent-daemon/test/pcb-dfm-simulate-and-rbac.test.mjs \
  packages/agent-daemon/test/v4-distilled-rag-and-pcb-gate.test.mjs \
  packages/agent-daemon/test/knowledge-modules-lessons.test.mjs \
  packages/agent-daemon/test/search-provider-upgrade.test.mjs \
  packages/agent-daemon/test/v6-agent-identity-rbac.test.mjs \
  packages/agent-daemon/test/v9-pcb-block-first-library5.test.mjs \
  packages/agent-daemon/test/v10-pcb-engine-upgrade.test.mjs \
  packages/agent-daemon/test/v11-unleash-weights-and-agent.test.mjs \
  packages/agent-daemon/test/v12-block-copper-inheritance.test.mjs \
  packages/agent-daemon/test/v17-sch-branch-layout-and-passive-display.test.mjs \
  packages/agent-daemon/test/v18-sch-t5-feedback-fixes.test.mjs \
  packages/agent-daemon/test/v19-pcb-router-ortho-and-preview-guard.test.mjs \
  packages/agent-daemon/test/v20-sch-t1-feedback-fixes.test.mjs \
  packages/agent-daemon/test/v21-cot-guard.test.mjs \
  packages/agent-daemon/test/v22-sch-sandbox-crossblock.test.mjs \
  packages/agent-daemon/test/m5d-gnn-onnx-integration.test.mjs \
  packages/agent-daemon/test/pcb-v2-double-sided-and-ergonomics.test.mjs \
  scripts/test/
bun test --timeout 60000 packages/agent-daemon/test/v13-builtin-ort-worker.test.mjs
bun test --timeout 60000 packages/agent-daemon/test/v3-ort-worker.test.mjs
bun test --timeout 60000 packages/agent-daemon/test/v5-neural-models-workflow.test.mjs

# 3. Web 控制台类型检查与性能/分块/设置测试
cd packages/pinion-ui
bunx tsc --noEmit
bun test test/settings-subscription-usage.test.ts test/parts-memory-ui.test.ts test/v6-distilled-panel.test.ts test/perf-session-loading.test.ts test/markdown-blocks.test.ts
cd ../..

# 4. 一键编译运行时并打包标准桌面安装包（输出至 release/dist/）
bun run release
```

---

## 🛡️ 猫猫保命声明：不偷数据，也不乱盖你的心血

- **开源数据绝不夹带私货**：
  - 随仓附带的 [`parts-vectors-seed.db`](./packages/agent-assets/memory/parts-vectors-seed.db) 只有不可逆 256 维 `int8` 向量和系列指针，没有第三方原话描述、阶梯价或库存表；
  - 蒸馏双知识包已经过脱敏和路径清洗，零本机路径、零第三方私有元数据。
- **跨 Beta 升级 & 安装包防丢数据**：
  - 个人配置、API Key 和本地库全部被 `.gitignore` 排除；
  - **标准桌面安装版数据隔离（升级/卸载不丢家当）**：默认只有标准桌面安装版，只读程序和数百 MB 模型留在安装目录，你的 API Key、对话记录和器件记忆库统一隔离在系统 `userData`（Windows 为 `%APPDATA%\JLC EDA-Pi Agents\`，且 `deleteAppDataOnUninstall: false`），**覆盖升级甚至卸载重装都不会抹掉配置与数据**（也不在用户目录重复拷贝大体积只读模型）；
  - **本地运行包目录保护**：使用 `bun run release:runtime` 重建 `release/` 时，[`scripts/publish-release.mjs`](./scripts/publish-release.mjs) 会严格保留 `data/memory/parts-memory.db`、`release/agent/workspaces/`、`release/agent/pi-home/{auth.json,models.json,sessions/}` 与 `packages/pinion-ui/data/pinion.db` 不被覆盖。

---

## 🏆 路线图达成清单（画过的饼已全兑现）

- [x] **SCH 4 只猫闭环**：需求拆解 / PDF 精读选型 / `Draft` + 无墙草稿桌 + 0.1" 网格画图 / 终审交接 `pcb-brief.yaml`
- [x] **双本地向量模型 & 5 大 RAG 沉淀库**：`EmbeddingGemma 2` + `GTE Reranker`（`Apache-2.0` INT8 离线预置，RRF + `0.55` 精排闸门）+ 库 1 私有物料记忆 / 库 2 公开目录雷达（`69.9 MB` `int8` 种子）/ 库 3 蒸馏方案与子电路（`schema v4.1.0`：`560` 方案 + `560` 子模块 + `250` 工程 + `506` 种子模块）/ 库 4 经验卡（`65` 份 + `1,500` 高频缺陷）/ 库 5 可执行工具沙盒（`28` 个内置工具）
- [x] **PCB Block-First 3 只猫闭环**：板框叠层与贴片面别协商 → 局部异形炼块（`Micro` + `Micro-Judge` + 色块预布线）→ 外露接口钉边 + `Macro` 搭积木 → `PcbPatch` 原子落盘
- [x] **铁包公 Rust & 库 5 沙盒**：41,959 行纯安全 Rust（正交 3D 颈缩布线 / 等长 / SI-PI 物理审计 / MNA SPICE / `Sense v3` GNN）+ `pcbTrackMicroOps` 微创手术三件套 + 28 个内置工具 + 全量开放 EasyEDA CLI
- [x] **`0.2.0-beta.2` 目标 · 块内铜皮直承 & 2.5D 增量布线**：Stage 1 预览铜皮经 4 重安全门禁直承入 Stage 3，Stage 3 并查集跳过块内只拉跨块走廊（[`v12`](./packages/agent-daemon/test/v12-block-copper-inheritance.test.mjs)）
- [x] **`0.2.0-beta.2` 目标 · 控制台长会话丝滑改造**：首屏 50 条窗口、Markdown 稳定块 `React.memo` 缓存、大图按需二进制加载、增量事务持久化
- [x] **`0.3.0-beta.1` · Bun 单运行时统一 & 免 Python ORT & Electron 桌面安装包链**：`bun:sqlite` 兼容层 + 内置 `onnxruntime-node`（DirectML GPU 加速）+ 离线依赖瘦身 + 预置 INT8 RAG 模型 + Win NSIS / Linux DEB 桌面安装包（发版零 Node / 零 Python 依赖）
- [x] **`0.3.1-beta.1` · SCH 防翻车加固 + PCB 多层/双面/外露接口 & 颈缩出线**：统一网络分类 + `Pin-exit`/0ms 短路门禁 + `reflow_modules` 自动扩幅 + 2~8 层自动叠层与 `single_top`/`double_sided` 双面贴片 + 外露接口贴齐/悬出 + Rust 八向颈缩逃逸 + 设置页订阅用量修复
- [x] **`0.3.1-beta.2` · SCH 块级沙盒 + PCB 瓶颈分析 & 逐连接过孔 + 模型元数据修复**：`schBlockSandbox` 本地沙盒原子落盘、`bottleneckAnalyzer` 最宽路径诊断、`via_hole_nm`/`via_diameter_nm` 透传、`ModelPicker`/`modelsConfig` 修复、`subsessionCallback` 防误报、完整 `THIRD_PARTY_NOTICES.md`；暂撤安装包与预置权重
- [x] **`0.3.2-beta.1` · `OXME v4.0.0-apache2` 全新纯宽松底座 + 正交走线大进化 + 微创修线工具**：全部 7 个 Apache-2.0 From-Scratch ONNX 模型 + `1,680` 条纯宽松 PGIX 模板 + `3,682` 仓 SPDX 归属台账；Rust `ROUTE3D` 正交阻抗/贴合槽/过孔阵列中槽/Steiner 直连过孔中心；`pcbTrackMicroOps` 微创手术三件套；SCH 智能直连标注与 `Draft v3.5`（52 维）适配
- [x] **`0.3.2-beta.2` · `recurring-pitfalls` 雷达 + 搜索多引擎路由 + SCH 跨块沙盒 + `cotGuard` + 项目审计面板**：`1,500` 条高频缺陷 + `250` 整板工程 + `distilled-rag-pack.json` `schema v4.1.0`；Gemini Grounding/博查/Serper/智谱意图路由；`schBlockSandbox` 只读跨块锚点；32k CoT 熔断与 `<cot_plan>` 折叠；`ProjectAuditSection` 审计面板
- [x] **`0.3.2-rc.1` · 第 8 只打工猫 `library`（S2.5 建库专员）+ Windows `.exe` 安装包恢复上架**：双轨 PDF/模块真源 + 3 级封装降级（复用/17 类 IPC 向导/自定义 `0.127 mm` 硬校验）+ 双渲染图自检 + 原子回填 `circuit.yaml`；`schema v4.1.0` 健康探针统计兼容修复；打包上架 Windows `.exe` 安装包与 `SHA256SUMS.txt`
- [x] **`0.3.2-rc.2` · 3 层嘉立创 DFM + 5 大 Rust 后仿真 & SI/PI + 提纯 PCB 3 角色分工**：`eda_pcb_dfm_check`（18 PCB + 7 SMT + 4 本地校准项，Apache-2.0 致谢 `eext-jlc-order-dfm-checker`）；`eda_pcb_simulate`（`dc_ir_drop`/`impedance_crosstalk`/`si_pi_geometry`/`pdn_ac`/`signal_channel`，Rust 总计 `41,959` 行）；`pcb_review` 提纯为严格只审不改独立门禁；重新打包上架 Windows `.exe`
- [ ] **`0.3.2` 正式版 · 多实板与多厂商验证收口**：完成多轮实板/多模型验证后发布首个非 Pre-release 正式版（亮起 GitHub `Latest` 卡片）

---

## 🙏 站在大佬肩膀上 & 开源协议

- **核心框架与控制台**：[Pi Coding Agent](https://github.com/earendil-works/pi)（MIT）、[Pinion](https://github.com/suyashmohan/pinion)（MIT，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）、[EasyEDA Pro API & CLI 生态](https://pro.lceda.cn/)（`@jlceda/pro-api-types`）。
- **本地 RAG 与推理**：[Google EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2)（Apache-2.0）、[Alibaba-NLP gte-multilingual-reranker-base](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)（Apache-2.0）、[Transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0）、[ONNX Runtime](https://github.com/microsoft/onnxruntime)（MIT）。
- **底层积木**：[Rust](https://www.rust-lang.org/)、[Bun](https://bun.sh/)、[Electron](https://www.electronjs.org/)、[Next.js](https://nextjs.org/)、[Drizzle ORM](https://orm.drizzle.team/)、[Zod](https://zod.dev/)、[@napi-rs/canvas](https://github.com/Brooooooklyn/canvas)、[pdf-reader-mcp](https://www.npmjs.com/package/@sylphx/pdf-reader-mcp)、[PDF.js](https://github.com/mozilla/pdf.js)、[open-websearch](https://www.npmjs.com/package/open-websearch)、[models.dev](https://models.dev/)。
- **延伸阅读**：[版本号契约](./docs/VERSIONING.md) · [系统架构](./docs/ARCHITECTURE.md) · [PCB Block-First 主路径](./docs/PCB-LEVEL3-BLOCK-FIRST.md) · [历史外围布局 IR/探针](./docs/M3A-PCB-PLACEMENT-IR.md) · [M2C 探针](./docs/M2C-PCB-PROBE.md)
- **开源许可**：[Apache License 2.0](./LICENSE)（第三方与 Pinion MIT 声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 与 [`packages/pinion-ui/LICENSE`](./packages/pinion-ui/LICENSE)）。
