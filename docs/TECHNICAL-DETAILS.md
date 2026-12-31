# JLC(Easy) EDA-Pi Agents — 全栈技术说明书

> 本文是从主页 [README.md](../README.md) 拆出的二级技术文档，把项目里的真实工程细节一次摊开讲透：**搜索与 PDF 小巧思、8 只猫无损串行上下文卸载、7 个 Apache-2.0 本地 ONNX、双向量模型与 5 大 RAG 沉淀库、42.5k 行零依赖纯安全 Rust、三层隔离沙盒、3 层嘉立创 DFM 与后仿真、`cotGuard` 上下文工程以及 `opsLedger` 防篡改审计包。**

---

## 1. 为什么不只靠纯文本大模型？

实话实说，严肃一点的 AI 硬件工作流普遍都很严谨——一样会查数据手册、核对网表、跑官方 DRC，**真正让硬件佬抓狂的其实就两件事：图画得不够好看，而且效率太低、太烧 Token 了。**

让通用大模型只用记事本手敲毫米坐标画四层板，做是能做对，但又慢又折磨。猫猫设计院只让大模型当包工头和审稿人，把空间直觉、几何物理和重复体力活全拆出去：

| 痛点 | 通用 AI / 纯文本 Agent 怎么熬 | 🐾 本项目怎么提速又提颜值 |
|---|---|---|
| **原理图颜值** | 能连对网表，但排布松散、交叉绕远，反复微调好多轮 | **`Draft` + `Draft-Judge`** 先排子块流向，在**无墙无限草稿桌**画完一键 `reflow_modules` 扩幅排齐 |
| **选型、建库与算账** | 每颗料现翻几十页 PDF、冷门/淘宝模块没封装就卡壳，最坏角全靠 LLM 硬推 | **双本地向量模型（EmbeddingGemma 2 + GTE Reranker）+ 5 大 RAG 沉淀库**先缩圈；缺封装派 **`library` 建库猫**（复用/17 类 IPC 向导/自定义封装）；Rust `<0.2ms` MNA + 13 项最坏角直接算（缺容差老实报 `UNKNOWN`） |
| **LLM 看 PCB 板面** | 啃超长 JSON 或 ASCII 矩阵易看串行，截原图又来回缩放半天 | `@napi-rs/canvas` 渲染带毫米标尺与洋红缺陷框的 **CAM 语义色块 PNG**，一眼精准拍爪微调 |
| **PCB 布局与返工** | 靠 LLM 轮流挪坐标或用矩形框（AABB）占位，一改牵一发动全身 | **Block-First 异形俄罗斯方块**：`Micro`/`Macro` 出候选，子矩形咬合；支持**双面贴片**与**板边外露接口贴齐/合法悬出**；**块内铜皮 4 重安检直承** |
| **布线、DFM 与后仿真** | 靠通用自动布线或让 LLM 逐段试错改 DRC，轮次拉爆、Token 见底 | **纯安全 Rust**（`ROUTE3D` 正交阻抗/贴合槽/过孔中槽/八向颈缩、`BUS_PLAN`、`TUNE_*`）+ `route.gloss_tracks` 微创手术 + **3 层嘉立创 DFM** + **5 大 SI/PI 后仿真套件** |
| **上下文与协作** | 大量 API 文档与调试脚本塞满上下文，保存一下 Git 吐千行 UUID 噪声 | **库 5 三层按需召回**（28 个内置工具 + 硬隔离 JS 沙盒）+ **Track A/B 上下文卸载** + **`.eprj3` 语义级 Git** + **项目审计面板 & `cotGuard` 熔断** |
| **上手环境与长会话** | 得配多套运行时或 Python 环境，长会话挂几张 3 MB 大图界面掉帧 | **零 Node + 零 Python Electron 安装包**（内置 Bun + DirectML GPU）；前端首屏 50 条窗口 + 稳定块缓存 + 大图按需拉取 |

---

## 2. `v0.3.2-rc.2` 都攒了些啥真本事？

> 猫猫守则第一条：**能跑的绝不藏着掖着，还没补齐的边角也绝不硬吹。**

- ✅ **`v0.3.2-rc.2` 候选发行版重磅内容**：
  - **3 层嘉立创 DFM 制造性检查（`eda_pcb_dfm_check`）**：见第 10 节（改编自 Apache-2.0 官方开源扩展 [`easyeda/eext-jlc-order-dfm-checker`](https://github.com/easyeda/eext-jlc-order-dfm-checker)，详见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)）。
  - **5 大纯安全 Rust PCB 后仿真与 SI/PI 物理套件（`eda_pcb_simulate`）**：见第 6 与第 10 节。
  - **提纯 PCB 3 角色分工（严格“审改分离”）**：`pcb_floorplan` 统一接管实板布线、铺铜、丝印与微创修线落盘；`pcb_review` 提纯为**只审不改**独立门禁（HTTP RBAC 对所有微操路由硬拦 `403`）。
  - **模块化拆分 + `opsLedger` 哈希链审计台账 + `audit-bundle` 复现导出包**（当前已在本地 `main` 提交，见第 11 节）。
- ✅ **`v0.3.2-rc.1` / `beta.2` 合入的硬核升级**：
  - **第 8 只打工猫 `library`（S2.5 器件与封装建库专员）**：[`library.md`](../packages/agent-assets/prompts/library.md)、[`edaLibraryBuildService.ts`](../packages/agent-daemon/src/tools/edaLibraryBuildService.ts)、`CustomDeviceSpecSchema`；双轨真源 + 3 级封装降级 + 双渲染图自检 + 原子回填 `circuit.yaml`。
  - **知识与搜索升级**：[`recurring-pitfalls.json`](../packages/agent-assets/subcircuits/recurring-pitfalls.json)（`240` 条高纯度清洗高频缺陷）、[`seed-modules.json`](../packages/agent-assets/subcircuits/seed-modules.json)（`741` 条种子模块）、`project_schemes`（`250` 整板参考工程）、`distilled-rag-pack.json`（`oxme-v1.1.0` / `schema v4.1.0` Apache-2.0）+ [`server.ts`](../packages/agent-daemon/src/server.ts) 统计兼容修复；多引擎意图路由搜索升级。
  - **SCH 跨块沙盒与 `cotGuard` 防抽风**：[`schBlockSandbox.ts`](../packages/agent-daemon/src/tools/schBlockSandbox.ts) 只读跨块锚点、[`cotGuard.ts`](../packages/agent-assets/extensions/eda-tools/cotGuard.ts) 32k 思维链熔断、[`cotPlan.ts`](../packages/pinion-ui/lib/cotPlan.ts) `<cot_plan>` 折叠与 [`ProjectAuditSection.tsx`](../packages/pinion-ui/components/ProjectAuditSection.tsx) 审计面板。
  - **纯 Bun 迁移与零 Node.js GitHub Actions CI**：见第 13 节。
- ✅ **`v0.3.2-beta.1` 及更早延续的底座**：
  - **全新 `OXME v4.0.0-apache2` 纯宽松清洁底座（Apache-2.0）**：全部 7 个 From-Scratch 本地 ONNX 模型与 `1,680` 条纯宽松 PGIX 模板（`945` 个唯一开源仓库，`0` copyleft），训练自 `3,682` 个宽松开源硬件仓库 / `5,967` 块板卡，完整 SPDX 台账见 [`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](../packages/agent-assets/models/THIRD_PARTY_NOTICES.md)。
  - **Rust `ROUTE3D` 正交走线大进化**：正交阻抗抑制长斜劈线、平行贴合槽、过孔阵列中槽直穿、Steiner 直连过孔中心、`100 mm` 板 `4 mil` / `58 mm` 板 `2 mil` 自适应网格、八向颈缩逃逸；配合 [`pcbTrackMicroOps.ts`](../packages/agent-daemon/src/pcb/pcbTrackMicroOps.ts) 微创手术三件套、2~8 层自动叠层、双面贴片、外露接口贴齐/悬出与 `bottleneckAnalyzer`。
- 🚧 **边界与坦白**：
  - 仍是 `Pre-release` 候选版，Windows `.exe` 暂未配置商业代码签名证书；macOS 打包分发尚未配置；
  - NVIDIA **CUDA** 需可选自配本地 Python + `onnxruntime-gpu`（默认 DirectML / CPU 免 Python）；
  - Rust MNA 为**线性小信号/瞬态**（不管压摆率削顶与磁芯饱和）；沙盒色块图不冒充官方 DRC；最终签收一律以嘉立创 EDA 官方 `detailed_drc` 与 `0` 飞线为准。
  - 工程迁移模块 [`migrationService.ts`](../packages/agent-daemon/src/tools/migrationService.ts) 负责 **嘉立创在线工程 / `.epro2` ↔ 本地 `.eprj3` 迁移**；本仓不包含手写 KiCad/Altium 原生文件写回器（接手外部工程时可先走嘉立创官方导入成 `.eprj3`，再由本平台做精修、换料、DFM/SI-PI 与修 DRC）。

---

## 3. 8 只打工猫的真正核心：无损的串行工作流上下文卸载

角色分工和会话级 RBAC 令牌只是**防越界护栏**——多智能体架构在这里真正解决的头号难题，是**长链路硬件设计的上下文膨胀与注意力退化**。

如果把“搜料 → 啃多份 80 页 PDF → 建冷门封装 → 画多页原理图 → 异形摆件 → 布线 → 查 DFM / SI-PI → 修 DRC”全塞进同一个长对话，几十万 Token 的试错废话、临时脚本与大图会把模型撑糊涂。我们的解法是：**每一站都在短寿命独立子会话里施工，过程垃圾随子会话丢弃，真源结论全部无损落盘成磁盘硬契约，下一站只加载干净的交接单继续接力：**

```text
[阶段接力 · 过程垃圾随子会话蒸发，真源契约无损落盘]

  orchestrator (包工头 · 主脑)
    └─ 落盘 plan.yaml（电源树 / 模块边界 / 跨页信号）
        │
        ├─▶ selection (S2 · 一模块一独立上下文)
        │     啃整本 PDF、比选库存、跑电气验算
        │     └─ 卸载中间过程，无损落盘：circuit.yaml + design.md + 验算回执 + 库 1 PDF 事实
        │
        ├─▶ library (S2.5 · 按需拉起)
        │     查手册/排针、3 级建封装、看双渲染图自检
        │     └─ 卸载过程，无损回填：device_uuid / library_uuid 原子写回 circuit.yaml
        │
        ├─▶ script (S3 · 一页一独立上下文)
        │     无墙草稿桌 + 跨块只读锚点 + Draft 排齐落盘真画布
        │     └─ 卸载坐标草稿，真源直接留存在嘉立创 .esch2 图页
        │
        └─▶ audit (S4)
              核对网表防漂移、收割新子电路入库 3
              └─ 无损交棒：pcb-brief.yaml ── handoff_to_pcb ──▶ 启动干净的 PCB 域主脑！

  pcb_floorplan (PCB 总规划 · 干净上下文接棒)
    └─ 读 pcb-brief.yaml，协商板框/叠层/贴片面并钉边外露接口 → 落盘 pcb-constraints.yaml
        │
        ├─▶ pcb_layout (局部沙盒 · 一块一独立上下文)
        │     (0,0) 无板框炼成异形块 + 试布线看色块 PNG
        │     └─ 卸载试错图，无损落盘：ModuleBlock（含 collisionRects 与安全 localTracks/localVias）
        │
        └─▶ pcb_review (独立质检 · 只审不改)
              读实板快照跑 DFM + 5 大 SI/PI 后仿真 + 官方详细 DRC / 飞线
              └─ 无损回传：结构化缺陷清单（标明 live_micro / sandbox_repack）打回 floorplan（同错 3 次熔断摇人！）
```

> **为什么这套“独立子会话”比普通黑盒多 Agent 更香？**
> 1. **硬件岗位天然清晰，好按站配模型省钱**：相比纯写代码时“架构/实现/测试”经常搅成一团，硬件从选型、建库、画图、布局到质检的边界极其明确——包工头与质检可以用推理强的贵模型，规范清晰、照单施工的环节可以换更便宜快速的模型（支持保存/切换多套命名角色模型预设）。
> 2. **不是黑盒工具调用，而是人可随时插手的子会话**：每一站都是控制台里独立可见、可随时点进去的 **子会话**，作为串行工作流的一环显式存在——发现不对劲，人可以直接在该站里插话纠偏、改参数、暂停或拍板，不必等整条黑盒流水线跑崩再从头重来。
>
> **配角护栏（RBAC + 双重熔断器）**：通过 [Pi Coding Agent](https://github.com/earendil-works/pi) + Zod 契约 + 会话级 RBAC 令牌把每只猫锁死在自家权限边界里，防止越界覆盖上游契约；`pcb_review` 同错 3 次熔断摇人，[`cotGuard.ts`](../packages/agent-assets/extensions/eda-tools/cotGuard.ts) 在思考链达 `32k` 时自动中止并折叠重跑。

---

## 4. 搜索工具与 PDF 解析的小巧思

硬件 Agent 最容易翻车的不是画图，而是**搜到垃圾文库网页、抓回一个 HTML 登录页当 PDF、或者用纯文本啃崩了芯片手册的焊盘尺寸图**。我们在搜索和 PDF 链路里塞了一整套实用巧思：

### 🔍 多引擎搜索与防脏页机制（[`searchProvider.ts`](../packages/agent-daemon/src/tools/searchProvider.ts)）
- **意图路由 + 拖拽优先级**：中文/淘宝小模块查询优先走 **博查**（保留 `>360` 字富摘要）；英文/芯片 Datasheet 查询优先走 **Serper**（按 EN/CJK 自动本地化 `gl`/`hl` 参数）；同时支持 **Gemini Google Search Grounding**（对 Gemini 3+/4+ 自动最小化 `thinkingConfig` 并过滤 thought parts，遇 HTTP 400 自动回退）与 **智谱搜索**（`search_pro` 遇 `403`/`429` 自动降级 `search_std`）。用户在设置页拖拽排序即严格生效。
- **三档按 Key 隔离冷却熔断器**：同一个 API Key 遇 `429` 限流冷却 **2 分钟**、网络抖动冷却 **3 分钟**、`401`/`403` 鉴权失败冷却 **15 分钟**，避免雪崩重试；设置页测活支持 `bypass_cooldown` 一键跳过并重置冷却。
- **登录墙硬拦截 + 权威站点重排**：内置 `LOGIN_WALL_HOSTS` 直接拦截淘宝/文库等需登录站点（防止白抓空壳页）；`rerankHardwareSearchResults` 自动给原厂、PDF 与开源硬件站加权，把内容农场压到最底下。
- **Jina Reader 薄壳兜底**：遇到需要 JS 渲染才能看到正文的普通网页时自动走 Jina Reader 抓取正文（同样屏蔽私网地址、登录墙与 PDF 链接）。
- **1-hop HTML-to-PDF 直链发现**（[`partsService.ts`](../packages/agent-daemon/src/tools/partsService.ts)）：在可信开源硬件页面上跳一跳自动解析并排序出 MPN 对应的官方 PDF 手册直链，同时跳过人机验证与登录墙站点。

### 📄 PDF 手册精读与双模智能路由（[`pdfPageUtils.ts`](../packages/agent-daemon/src/tools/pdfPageUtils.ts) & [`partsService.ts`](../packages/agent-daemon/src/tools/partsService.ts)）
- **URL 哈希隔离缓存 + 非 PDF 硬拒绝**：`fetch_datasheet` 按显式 URL 哈希隔离缓存，响应不是真实 PDF 直接拒收，彻底告别“把 404/登录 HTML 存成 `.pdf` 喂给模型”。
- **拦截内置 `read` 误吞二进制 PDF**：Extension 层直接拦截对 `.pdf` 的 `read` 调用，自动重定向到 `fetch_datasheet` + `mcp__pdf_reader__read` / 按页精读工具，省下爆掉上下文的垃圾乱码。
- **按页切片 + 双模视觉路由**（已由 `pdf-auto-routing.test.mjs` 回归锁定）：只切出需要核对的那几页拼成轻量小 PDF；如果当前视觉模型支持原生 PDF 输入就直吞切片，不支持就自动渲染成**高清白底 PNG** 再送给视觉模型精读（查机械封装图与引脚定义绝不靠猜）。
- **Mistral OCR 强化**：自动内联 `page.tables` 表格结构、替换未持久化的图片死链、并自动绕过历史遗留的损坏缓存。
- **读一次管一辈子**：核验过的耐压/压差/噪声/PSRR/引脚暗坑连同**页码与原文摘录**直接写进库 1 `lcsc_datasheet_facts`，下次选型直接查库免重啃手册。

---

## 5. Block-First 异形搭积木 + CAM 色块图

参考 [`docs/PCB-LEVEL3-BLOCK-FIRST.md`](./PCB-LEVEL3-BLOCK-FIRST.md)，局部和全局彻底接成了增量闭环：
1. **Stage 1 · 各自炼块**：脱离板框在 `(0,0)` 纯局部坐标系把每个模块炼成紧致异形 `ModuleBlock`——带真实器件拼出来的 `collisionRects[]`（L 形、T 形、中空环形阵 `block.circular_array`），支持 `default_layer: 1|2` 或 `double_sided` 自动背面翻放小阻容，并顺手用 Rust 试布线沉淀 `localTracks`/`localVias`。
2. **Stage 2 · 宏观俄罗斯方块 + 外露接口先钉边 + 铜皮安检**：先按 `pitfall-pcb-edge-connector-flush-orientation` 把 USB-C/耳机座/TF 卡槽/板载天线精准钉在板边（允许外壳贴齐或合法悬出），再用 [`Macro`](../packages/agent-assets/models/manifest.json)（`BoardFlow-HG` + Lock Inpainting）做精确子矩形咬合；落盘前 `filterSafeInheritedCopper` 逐网核验板框/孔距、跨块铜距并**硬禁盘中孔**——合格块内铜皮原子保留，擦碰即整网重布。
3. **Stage 3 · `PcbPatch` 窄门 + 2.5D 增量跨块拉线**：人工锁件（`PrimitiveLock` / `locked_refs`）一根猫毛都不准碰；事务落盘并回读校验后，`planIncrementalNetConnections` 用 2.5D 并查集跳过已连通块内网络，只补跨块 MST 桥接走廊，再跑铺铜、丝印和官方详查 DRC。
4. **CAM 级色块渲染**（[`blockVisualRenderer.ts`](../packages/agent-daemon/src/pcb/blockVisualRenderer.ts)）：专治 VLM“眼瞎”——不画 GND 蜘蛛网（深灰 `⊥` 方块替代）、NPTH 定位孔涂黑加白圈、8 色高对比网络 + 真实线宽试布铜线、碰撞和 `Micro-Judge` 缺陷甩出荧光洋红 `#FF006E` 框。

---

## 6. 重量级纯安全 Rust 计算内核（[`packages/eda-core/`](../packages/eda-core)）

- **体量与安全**：当前工作区共 **`72` 个 `.rs` 文件 / `42,512` 行纯安全 Rust**（已按子模块拆分为 `bus_plan/`、`length_match/`、`mna_spice/`、`relaxed/`、`router3d/`、`si_pi_audit/`、`solver/`、`eda_core_cli/`），启用 `#![forbid(unsafe_code)]`，**零第三方 crate 依赖**（包括纯 Rust 手写 `Sense v3` ONNX 推理！）。
- **核心引擎矩阵**：
  - **`ROUTE3D`**：`2~8` 层自动叠层体素布线（`100 mm` 板 `4 mil` / `58 mm` 板 `2 mil` 自适应网格），**硬禁盘中孔**，带正交阻抗、平行贴合槽、过孔阵列中槽直穿、Steiner 直连过孔中心、消除 `< 90°` 锐角折返与锐角 Y 叉，并支持**粗电源线八向颈缩逃出细间距焊盘**；
  - **`BUS_PLAN` / `TUNE_*`**：并行总线分层与交叉下界诊断 + 蛇形等长（内置嘉立创 `jlc_2l` / `jlc_4l_7628` / `jlc_4l_3313` / `jlc_6l_3313` 叠层延迟模型）；
  - **`MNA_SPICE`（`<0.2ms` 线性小信号/瞬态）+ Tier-1 13 项最坏角**：支持 DC / Tian 环路增益 / TR-BDF2 瞬态 / PDN `Z11` / 2-Port S 参数，**缺上下界容差老实报 `UNKNOWN`，绝不伪造 `PASS`**；
  - **`SI_PI_AUDIT`**：R1~R9 几何物理审计（退耦回路、差分对耦合、晶振包地、二分槽位旁路匹配、参考平面回流、散热焊盘过孔等）；
  - **`LEGALIZE` / `RELAXED` / `Sense v3` GNN**：无碰撞合法化投射、松弛型布局与纯 Rust 零依赖亚电路识图推理。
- **持久化 stdio Worker**：通过 `eda-core-cli --serve` 常驻通信，省去冷启动进程开销并支持异常重启恢复。

---

## 7. 三层硬隔离沙盒体系

为了既让 Agent 放飞手脚写脚本/排局部积木，又绝对不弄炸宿主机或真板子，项目搭了三层各司其职的沙盒：

1. **库 5 可执行 JS 脚本沙盒**（[`pcbToolSandbox.ts`](../packages/agent-daemon/src/pcb/pcbToolSandbox.ts)）：
   - 独立 `node:worker_threads` 线程，V8 **`resourceLimits` 64 MB 老生代堆上限**，超时强杀；
   - **纯 VM-Realm `node:vm`**：`codeGeneration: { strings: false, wasm: false }`、`microtaskMode: 'afterEvaluate'`，**零宿主对象或函数注入**（`snapshot` 与 `params` 只作为 JSON 字符串跨越边界）；
   - 使用 `vm.compileFunction` 防止 IIFE 逃逸，`64 KB` 源码上限，正则拦截 `eval`/`Function`/`child_process`/`worker_threads`/`fetch`/`WebAssembly`；跑通验证后的脚本可沉淀回 `tool-library.db` 复用。
2. **SCH 原理图块级沙盒**（[`schBlockSandbox.ts`](../packages/agent-daemon/src/tools/schBlockSandbox.ts)）：
   - 脱离真画布在内存排布并支持**跨块只读锚点对齐**（`align.to` / 已有器件不可被重复摆放），强校验符号真源（缺符号直接拒绝，绝不伪造 2 脚假方框），通过后才原子提交。
3. **PCB `(0,0)` 无板框异形积木沙盒**：
   - `pcb_layout` 只在纯局部沙盒打磨 `ModuleBlock` 与 Rust 试布线，生成色块 PNG 复盘；只有经过 `pcb_review` 对照原理图与 4 重铜皮安检后才允许通过 `PcbPatch` 原子落盘真板子。

---

## 8. 7 个 Apache-2.0 本地 ONNX 模型（[`OXME`](https://github.com/bac213/oxme) `v1.1.0-apache2` / `v1.0.0-apache2`）× 免 Python ORT

- **全量纯宽松 From-Scratch**：全套 7 个模型均源自姐妹仓 [**`bac213/oxme`**](https://github.com/bac213/oxme)（Apache-2.0，`0` copyleft）：**`Sense` / `Draft` / `Draft-Judge` / `Micro-Judge Balanced` / `Micro-Judge Copper` 已更新至 `v1.1.0-apache2`**，**`Macro` / `Micro` 保持 `v1.0.0-apache2`**；**完整 SPDX 归属与训练台账数据维护于姐妹仓 [`bac213/oxme`](https://github.com/bac213/oxme)**（本仓快照见 [`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](../packages/agent-assets/models/THIRD_PARTY_NOTICES.md)）。
- **内置免 Python `onnxruntime-node`**：Windows DirectML GPU → CPU 自动级联，可选 Python 解锁 NVIDIA CUDA；无 GPU/驱动时冒烟推理退回 CPU 会显式弹出 `hint` 提示。
- **6 大模型家族 · 7 个 ONNX 模型**：
  - **`Sense`**（`v1.1.0-apache2`，`subcircuit_gnn.onnx` + `1,680` 条纯宽松 PGIX 模板，**纯 Rust 零依赖推理**）：电路角色识别与退耦归属提示；
  - **`Draft` / `Draft-Judge`**（`v1.1.0-apache2`，`oxme.draft.v2` 52 维输入 / `oxme.draft_judge.v1`）：原理图排布先验 + 实时抓导线穿件、电源倒立、撞字；
  - **`Macro`**（`v1.0.0-apache2`，`oxme.macro.v1`）：异构图全板引导 + 顺着人工锁件补全其余位置；
  - **`Micro`**（`v1.0.0-apache2`，`oxme.micro.v1` top2/top4）+ **`Micro-Judge`**（`v1.1.0-apache2`，`oxme.micro_judge.v1` balanced/copper）：流匹配局部排布 + 均衡/铜皮双维度打分，专抓 8 类硬件丑操作。

---

## 9. 双本地 INT8 向量模型 + 5 大 RAG 沉淀库

在猫猫设计院，**“本地双 INT8 向量引擎 + 5 座分层沉淀库”才是让 8 只猫不瞎猜、不踩重复坑、不爆上下文的核心底座。**

### ① 离线预置双 INT8 向量 & 重排模型（[`fetch-rag-models.mjs`](../scripts/fetch-rag-models.mjs)，全部 Apache-2.0）
桌面安装包已默认离线预置两颗 **Q8/INT8 量化纯文本模型**（零外网即可本地混合检索，省掉用不到的音视频编码器，约 `671.72 MB`）：
- **向量嵌入 · [`google/embeddinggemma-2`](https://huggingface.co/google/embeddinggemma-2)**（`onnx-community/embeddinggemma-2-ONNX`，`q8/int8`，**`256` 维**，与随仓 `69.9 MB` 向量种子空间严格对齐）
- **语义精排 · [`Alibaba-NLP/gte-multilingual-reranker-base`](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)**（`onnx-community`，`q8/int8`，CPU AVX/VNNI 友好）

**检索流水线**：`Lexical / FTS5 词法初筛` → `EmbeddingGemma 2 向量召回` → **`RRF (k=60)` 融合排序** → **`GTE Reranker` Sigmoid 精排闸门**（默认阈值 **`0.55`**，不达标宁可返回 0 条绝不凑数；缺失模型时自动优雅降级不崩流程）。控制台支持 **Lite / Standard / Pro** 三档选型雷达自由切换。

### ② 5 大 RAG 沉淀库（公私分离 · 分层演进 · 按需召回）

| 编号 | 沉淀库 | 存储载体 / 规模 | 干嘛用（越画越强） |
|---|---|---|---|
| **库 1** | **私有物料记忆库** | `parts-memory.db`（`parts_memory` / `lcsc_datasheet_facts`） | 沉淀你用过的 `verified` / `board_proven` 常用料、原厂 PDF 实读参数与**单料避坑笔记**，下次选型优先复用 |
| **库 2** | **公开器件目录 & 系列雷达** | `parts-memory.db`（`parts_series`）+ `parts-vectors.db`（仅 3 张表）+ 随仓 `69.9 MB` 不可逆 `int8` [`parts-vectors-seed.db`](../packages/agent-assets/memory/parts-vectors-seed.db) | 按 `catalog_code` 品类**强分区隔离**，搜“高耐压低 Iq 降压”直接跨厂召回同类替代系列 C 编号 |
| **库 3** | **子电路与整板方案库** | `subcircuitStore.ts` + [`seed-modules.json`](../packages/agent-assets/subcircuits/seed-modules.json)（**`741`** 条种子模块）+ 纯宽松 Apache-2.0 [`distilled-rag-pack.json`](../packages/agent-assets/subcircuits/distilled-rag-pack.json)（`oxme-v1.1.0` / `schema v4.1.0`） | 从 `1,690` 份有效工程 / `12,403` 子电路硬筛蒸馏 **`560` 套方案 + `560` 个子模块 + `250` 个整板参考工程**（7 大域 · 28 品类），`audit` 验收通过还会自动收割新模块入库 |
| **库 4** | **统一经验与规范库** | `lessonSkillStore.ts` + [`lessons/`](../packages/agent-assets/lessons)（**`65`** 份规范/经验卡，含 **`35`** 份 `pitfall-*`）+ [`recurring-pitfalls.json`](../packages/agent-assets/subcircuits/recurring-pitfalls.json)（**`240`** 条高纯度跨项目高频缺陷） | 按阶段与网络硬锚点精准盯梢（板边外露接口朝向、`USB-C 5.1kΩ`、`AMS1117 + MLCC ESR`、MLCC 偏压降额），支持采纳/反悔闭环统计 |
| **库 5** | **可执行工具库** | `tool-library.db`（SQLite + FTS5） | L1→L2→L3 按需召回 **`28`** 个内置工具（`5` 成块 + `11` Rust 布线/过孔/微创修线/等长/铺铜/丝印 + `3` 诊断 + `9` EasyEDA CLI 配方，并用 `{ __edaUndefined: true }` 哨兵绕过 JSON 默认参数坑）+ JS 沙盒跑通即沉淀复用 |

---

## 10. 3 层嘉立创 DFM & 5 大 Rust 后仿真 / SI-PI 套件

- **`eda_pcb_dfm_check`（3-Tier JLC DFM）**（[`jlcOrderDfmCore.ts`](../packages/agent-daemon/src/pcb/jlcOrderDfmCore.ts) & [`pcbDfmService.ts`](../packages/agent-daemon/src/pcb/pcbDfmService.ts)）：
  - **L1**：只读探测官方 `eda.pcb_Dfm.getDfmAvailability()` / `checkDfm()`（公开版平滑降级）；
  - **L2**：改编自 Apache-2.0 官方开源扩展 [`easyeda/eext-jlc-order-dfm-checker`](https://github.com/easyeda/eext-jlc-order-dfm-checker)，在 `Scene` 快照上无头确定性跑齐 **18 项官方 PCB DFM + 7 项官方 SMT DFM + 4 项本地 `jlc-dfm` 校准补强项**（禁盘中孔 / 锐角残桩 / 铜距板边 / 贴装与 IPC-2152），附坐标映射、加价触发器与 `live_micro` / `sandbox_repack` 修单分组；
  - **L3**：自动探测本地 **JLC-DFM**（`dfmapp.exe`）。
- **`eda_pcb_simulate`（只读零改动终审门禁）**（[`pcbSimulateService.ts`](../packages/agent-daemon/src/pcb/pcbSimulateService.ts)）：
  1. `dc_ir_drop` — 真实铜皮 DC 电阻网格压降与 IPC-2152 走线温升；
  2. `impedance_crosstalk` — 嘉立创叠层 Hammerstad-Jensen `Z0`/`Zdiff` 与平行串扰 NEXT；
  3. `si_pi_geometry` — Rust `si_pi_audit`（R2 退耦回路 / R3 差分对 / R4 晶振包地 / R5 漏配旁路二分匹配 / R7 参考平面回流 / R8 散热焊盘过孔）；
  4. `pdn_ac` & `signal_channel` — 版图后 RLC 寄生提取 → Rust `mna_spice` 仿真。

---

## 11. 上下文卸载、`cotGuard` 熔断、语义 Git & 防篡改审计包

- **Track A / Track B 上下文卸载**（[`offload.ts`](../packages/agent-assets/extensions/eda-tools/offload.ts)）：Track A 按工具精细瘦身（`4/5/6/8 KB` 阈值）；Track B 默认 **`16 KB`** 写时无损卸载（保留单页 `web_search` / PDF 阅读不被切碎，多页巨型结果自动存成带行号目录的 `.yaml` 至 `.eda-agent/offload/`，按需 `read(path, offset, limit)` 精读）。
- **`cotGuard` 上下文工程与 32k 思维链熔断**（[`cotGuard.ts`](../packages/agent-assets/extensions/eda-tools/cotGuard.ts) & [`cot-guard/`](../packages/agent-assets/extensions/eda-tools/cot-guard) + [`cotPlan.ts`](../packages/pinion-ui/lib/cotPlan.ts)）：
  - **校准级流式 Token 估算**：针对中英混合 + 毫米坐标日志校准权重（CJK **`0.65 tok/char`**、ASCII 字母数字 **`0.345 tok/char`**），边吐流边无漂移累计；
  - **`gated` 按需门控（平时零额外开销）**：默认仅对易陷入几何/封装推演自旋的 `script` / `library` / `pcb_layout` / `pcb_review` 开启 `gated`（其余角色默认 `off`，且即便 `off` 仍保留熔断保镖）；顺畅推进时 **0 注入**，只在 `16,000` tok 软预警、熔断/卡死、`clean=false` / `NoPath` / 返工时精准出手；
  - **真实工具回执驱动 `<cot_plan>`**：按当前现场状态动态拼装通报与短锚点（不背死模板），强制把脑内打转压缩成结构化 `<cot_plan>`，前端流式自动折叠进 `ThinkingBlock`，气泡正文零 XML 污染；
  - **4 协议线格式兼容 + Prefill 自愈降级**：通吃 `openai-completions`（tool/user 尾部）、`anthropic-messages`、`openai-responses`、`google-generative-ai`；带静态不支持黑名单、**7 天 TTL** 非阻塞懒探测缓存与运行时 HTTP `400` 自动降级；
  - **三重防线 + 尾上下文折叠重跑**：`16,000` tok 软预警 → **`32,768` tok** 硬熔断（`90s` 卡死超时 / `360s` 单步硬超时）→ 自动中止 → **`collapseAbortedTailFragments` 清理残缺草稿**并注入收敛锚点 → 最多自动重跑 **`2` 次** → 仍未收敛安全暂停问人。
- **丝滑长会话 & `.eprj3` 语义级 Git**（[`packages/pinion-ui/`](../packages/pinion-ui)）：首屏 50 条分页 + Markdown 稳定块 `React.memo` 缓存 + 大图延迟按需加载 + 增量写库；内置 `.esch2`/`.epcb2` 语义级 Git Diff & 文件级合并，过滤保存噪声并计算移动位移 `(dx, dy, dRot)`。
- **`opsLedger` 哈希链 & `audit-bundle` 审计复现包**（[`opsLedger.ts`](../packages/agent-daemon/src/runtime/opsLedger.ts) & [`scripts/audit-bundle.mjs`](../scripts/audit-bundle.mjs)）：
  - Daemon 自动记录受追踪 API 调用至 SHA-256 哈希链 `ops-ledger.jsonl`（敏感信息自动脱敏，大 base64 自动省略）；
  - 控制台与 `bun run audit:bundle` 一键导出带 `SHA256SUMS.txt`、防 XSS HTML 报告、子会话树、媒体提取的纯 TS ZIP 审计包（带 Zip-Slip 与 CRC-32 完整性防护）；
  - CLI 支持 **`verify` / `inspect` / `diff` / `replay`**（`replay` 支持 `--stop-on-drift` 与退出码 `0/1/2`）。

---

## 12. 系统架构 & Monorepo 目录结构

```mermaid
flowchart TD
    User["🧑‍🔧 你（甲方拍板大王）"] <--> Desktop["🖥️ Electron 43 桌面壳 & 控制台 (:49630)<br/>Next.js 16 + Bun · 数据隔离 · 项目审计 & 语义 Git"]
    Desktop <--> Pi["🐾 8 只打工猫 (Pi Coding Agent)<br/>SCH+建库 5 只 + PCB 3 只搭积木"]
    Pi <--> Assets["🎒 猫猫百宝箱 (agent-assets)<br/>8 份工牌 · 65 份避坑卡 · 240 高频缺陷 · 7 个 Apache-2.0 ONNX · oxme-v1.0.0 蒸馏包"]
    Assets <--> Daemon["⚙️ 幕后苦力 Daemon (:49620)<br/>Bun 1.4+ (bun:sqlite) · 调度 · 三层沙盒 · 5 大 RAG · opsLedger"]

    subgraph Engines["苦力的四大法宝"]
        direction LR
        Rust["🦀 铁包公 Rust (eda-core)<br/>42.5k 行零依赖 · 3D 布线 · SI/PI · MNA · Sense v3"]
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

```text
eda-pi-agent-monorepo/
├── packages/
│   ├── protocol/          # 📜 交通法规：跨进程暗号 & plan/circuit/PCB Zod 死契约
│   ├── eda-core/          # 🦀 铁面黑猫 Rust（72 文件 / 42,512 行零依赖）：3D 布线、等长、SI/PI、MNA、Sense v3
│   ├── agent-daemon/      # ⚙️ 幕后大管家 (:49620)：模块化 server/pcb/scheduler/tools、三层沙盒、opsLedger、语义 Git
│   ├── agent-assets/      # 🎒 猫猫军火库：8 只猫工牌、65 份避坑卡、240 高频缺陷、7 个 Apache-2.0 ONNX + 归属台账、oxme-v1.0.0 蒸馏包
│   ├── pinion-ui/         # 🖥️ 老板监视器 (:49630)：基于 Pinion (MIT) 魔改，稳定块渲染/项目审计/审计包导出/语义 Git
│   └── desktop/           # 🪟 Electron 43 桌面壳：托管双服务 + 系统托盘 + Win NSIS / Linux DEB·AppImage 安装包打包
├── scripts/               # 🚀 后勤搬砖队：全仓版本检查、离线裁剪、RAG 拉取、桌面打包、audit-bundle CLI
├── docs/                  # 📖 祖传武功秘籍：本技术说明书、架构总纲、Block-First 心法、版本号铁律
├── legacy/eext-shell/     # 🪦 旧版 .eext 扩展小墓碑：纯命令行直驱上位后已退休，仅留档考古
├── .github/workflows/     # ✅ 零 Node.js GitHub Actions CI（checks / rust / daemon-tests）
├── bunfig.toml            # 📦 Bun 隔离链接配置
├── THIRD_PARTY_NOTICES.md # 🙏 第三方开源致谢与许可声明
└── package.json           # 👑 全仓老大：Bun 工作区配置 & 7 处版本号唯一真相源
```

---

## 13. 源码开发、本地打包、防翻车体检 & 零 Node CI

### 环境要求（开发 / CI 全程只需 Bun `>= 1.4`）
- **Bun** `>= 1.4`（`packageManager: bun@1.4.2`；脚本、测试、CI 均零 Node.js 22 依赖，已移除 `tsx`；第三方 CLI 如 `tsc`/`electron`/`electron-builder` 仍遵循通用约定）
- **可选 · Rust 工具链**（修改 `packages/eda-core` 或重新打包 release 时需要）
- **可选 · Python + `onnxruntime-gpu`**（仅执意启用 NVIDIA CUDA 时需要）

### 本地打包与开发启动
```bash
bun install
cd packages/pinion-ui && bun install --frozen-lockfile && cd ../..

# 1. 本地打桌面安装包（内置 Bun + 裁剪依赖 + 拉取离线 RAG 模型 + Electron 安装包，输出至 release/dist/）
bun run release

# 2. 仅生成免桌面壳本地运行目录（release/）
bun run release:runtime

# 3. 源码开发模式一键拉起（Daemon :49620 + Console :49630）或桌面壳
bun run build
# cargo build --release --manifest-path packages/eda-core/Cargo.toml
bun scripts/launch-pinion.mjs
# bun run dev:desktop
```

### 防翻车体检（与 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 对齐）
```bash
bun run version:check
bun run build
bun run typecheck
cargo test --manifest-path packages/eda-core/Cargo.toml

bun test scripts/test/
bun test --timeout 60000 \
  packages/agent-daemon/test/library-builder.test.mjs \
  packages/agent-daemon/test/ops-ledger.test.mjs \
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
  packages/agent-daemon/test/pcb-v2-double-sided-and-ergonomics.test.mjs
bun test --timeout 60000 packages/agent-daemon/test/v13-builtin-ort-worker.test.mjs
bun test --timeout 60000 packages/agent-daemon/test/v3-ort-worker.test.mjs
bun test --timeout 60000 packages/agent-daemon/test/v5-neural-models-workflow.test.mjs

cd packages/pinion-ui
bunx tsc --noEmit
bun test test/agent-models-section.test.ts test/agent-role-models.test.ts test/audit-bundle.test.ts test/cot-plan-extract.test.ts test/library-role.test.ts test/new-session-modal.test.ts test/pcb-review-role.test.ts test/project-audit.test.ts test/tool-labels-parity.test.ts test/markdown-blocks.test.ts test/perf-session-loading.test.ts test/settings-subscription-usage.test.ts test/parts-memory-ui.test.ts test/v6-distilled-panel.test.ts test/v6-neural-settings-ui.test.ts
bun test test/subsession-callback.test.ts
cd ../..
```

---

## 14. 数据隔离、路线图 & 开源协议

### 数据与安全声明
- 随仓 [`parts-vectors-seed.db`](../packages/agent-assets/memory/parts-vectors-seed.db) 仅有不可逆 256 维 `int8` 向量与系列指针，无第三方原话描述、阶梯价或库存表；蒸馏知识包已完成脱敏与路径清洗。
- **桌面安装版数据隔离**：只读程序和数百 MB 模型留在安装目录，API Key、对话记录和器件记忆库隔离在系统 `userData`（Windows 为 `%APPDATA%\JLC EDA-Pi Agents\`，`deleteAppDataOnUninstall: false`），**覆盖升级或卸载重装都不会抹掉配置与数据**。
- **本地运行包目录保护**：`bun run release:runtime` 重建 `release/` 时，[`scripts/publish-release.mjs`](../scripts/publish-release.mjs) 会严格保留 `data/memory/parts-memory.db`、`release/agent/workspaces/`、`release/agent/pi-home/{auth.json,models.json,sessions/}` 与 `packages/pinion-ui/data/pinion.db`。

### 路线图达成清单
- [x] **SCH 4 只猫 + S2.5 `library` 建库猫闭环**
- [x] **双本地向量模型 & 5 大 RAG 沉淀库**
- [x] **PCB Block-First 3 只猫闭环**（`pcb_review` 严格只审不改）
- [x] **铁包公 Rust 内核 & 三层硬隔离沙盒**（`72` 文件 / `42,512` 行纯安全 Rust）
- [x] **`0.2.0-beta.2` · 块内铜皮直承 & 2.5D 增量布线 + 长会话丝滑改造**
- [x] **`0.3.0-beta.1` · Bun 单运行时统一 & 免 Python ORT & Electron 安装包链**
- [x] **`0.3.1-beta.1` · SCH 防翻车加固 + 多层/双面/外露接口 & 颈缩出线**
- [x] **`0.3.1-beta.2` · SCH 块级沙盒 + 瓶颈分析 & 逐连接过孔 + 完整致谢声明**
- [x] **`0.3.2-beta.1` · `OXME v4.0.0-apache2` 纯宽松底座 + 正交走线 + 微创修线**
- [x] **`0.3.2-beta.2` · `recurring-pitfalls` 雷达 + 搜索多引擎路由 + 跨块沙盒 + `cotGuard` + 项目审计面板**
- [x] **`0.3.2-rc.1` · 第 8 只建库猫 `library` + Windows `.exe` 安装包恢复上架**
- [x] **`0.3.2-rc.2` · 3 层嘉立创 DFM + 5 大 Rust 后仿真 & SI/PI + 提纯 PCB 审改分离 + 零 Node.js CI**
- [x] **`0.3.2-rc.3` · RK3399 压测 Bug 全修（`v23`~`v26`）+ `OXME v1.0.0-apache2` 全套齐装 + `ask-user-afk` / 附件上传 + `case-01-rk3399` 入库 + Win/Linux 双平台自动 CD**
- [ ] **`0.3.2` 正式版 · 多实板与多厂商验证收口（亮起 GitHub `Latest` 卡片）**

### 站在大佬肩膀上 & 开源协议
- **核心框架与生态**：[Pi Coding Agent](https://github.com/earendil-works/pi)（MIT）、[Pinion](https://github.com/suyashmohan/pinion)（MIT）、[EasyEDA Pro API & CLI](https://pro.lceda.cn/)、[`easyeda/eext-jlc-order-dfm-checker`](https://github.com/easyeda/eext-jlc-order-dfm-checker)（Apache-2.0）。
- **本地 RAG 与推理**：[Google EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2)（Apache-2.0）、[Alibaba-NLP gte-multilingual-reranker-base](https://huggingface.co/Alibaba-NLP/gte-multilingual-reranker-base)（Apache-2.0）、[Transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0）、[ONNX Runtime](https://github.com/microsoft/onnxruntime)（MIT）。
- **底层积木**：[Rust](https://www.rust-lang.org/)、[Bun](https://bun.sh/)、[Electron](https://www.electronjs.org/)、[Next.js](https://nextjs.org/)、[Drizzle ORM](https://orm.drizzle.team/)、[Zod](https://zod.dev/)、[@napi-rs/canvas](https://github.com/Brooooooklyn/canvas)、[pdf-reader-mcp](https://www.npmjs.com/package/@sylphx/pdf-reader-mcp)、[PDF.js](https://github.com/mozilla/pdf.js)、[open-websearch](https://www.npmjs.com/package/open-websearch)、[models.dev](https://models.dev/)。
- **延伸文档**：[版本号契约](./VERSIONING.md) · [系统架构](./ARCHITECTURE.md) · [PCB Block-First 主路径](./PCB-LEVEL3-BLOCK-FIRST.md) · [历史外围布局 IR/探针](./M3A-PCB-PLACEMENT-IR.md) · [M2C 探针](./M2C-PCB-PROBE.md)
- **开源许可**：[Apache License 2.0](../LICENSE)（第三方与模型归属见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](../packages/agent-assets/models/THIRD_PARTY_NOTICES.md) 与 [`packages/pinion-ui/LICENSE`](../packages/pinion-ui/LICENSE)）。
