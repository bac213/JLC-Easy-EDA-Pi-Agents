# EDA-Pi-Agent 工程架构设计文档 (`ARCHITECTURE.md`)

> 面向 **嘉立创EDA专业版（EasyEDA Pro）** 的嵌入式 AI 硬件设计系统：以 **极薄 `.eext` 扩展壳 + 本地 `pi` 守护进程 + 内嵌 Web UI** 为核心，实现**单包分发、同步更新、任务门禁串行调度、可主动打断的二级子会话**。

---

## 1. 核心设计原则

1. **极薄扩展壳 + 全量本地托管（Single Distribution Package）**
   - EasyEDA Pro 的 `.eext` 运行在无 `fs`/`child_process` 权限的浏览器沙箱中。
   - `.eext` 仅保留两个长期稳定的最小模块：**`openIFrame` 容器页** + **`SYS_WebSocket` 通用 `eda.*` RPC 执行器**。
   - Web UI、Agent 编排、查芯片工具链、更新器全部收敛到本地分发包内，且在相对路径 `./ext/eda-pi-bridge.eext` 同步携带同版本扩展包。95% 的迭代仅需更新本地端，无需反复重导 `.eext`。
2. **三段式角色与权限隔离（编排 → 选型 → 脚本）**
   - **编排（主会话）**：拆解需求、维护全局任务门禁表、验收模块交接包、协调模块间接口，**不直接啃手册、不直接画画布**。
   - **选型（二级子会话）**：联网查芯片、下载解析 Datasheet PDF 验证电气参数（杜绝幻觉）、核对库与封装、输出单个模块的 `circuit.yaml` 与 `evidence.md`，**禁止写画布**。
   - **脚本（二级子会话）**：严格按照已验收的 `circuit.yaml` 通过 `.eext` 桥接调用 `eda.*` API 放置器件、连线、划定模块边界并做网表回读校验，**不擅自更改选型**。
3. **可由用户直接交互的二级子会话 + 主动打断（`request_user_decision`）**
   - 子会话挂靠在主会话的二级菜单下，用户可随时点入查看进度或直接对话。
   - 当选型（或脚本）子会话发现主会话初步计划存在电气/封装/库硬伤时，**不经主会话二手转述**，直接调用 `request_user_decision` 将状态置为 `waiting_user`（二级菜单高亮提示），向用户展示手册证据与备选方案由用户直接拍板；完成后携 `plan_changes` 回传主会话，由主会话统一修正全局计划并协调其他模块。
4. **克制并行的任务门禁调度（Task Gate Pipeline）**
   - 硬件模块高度耦合，代码层调度器强制约束：
     - **选型子会话严格串行（并发上限 = 1）**；
     - **总活跃子会话上限 ≤ 2**，仅允许 `上一个模块进入脚本施工` + `下一个模块开启选型` 的 1+1 轻流水线（或按依赖完全串行）；
     - 编排主会话在用户试图一次性并发多个选型时，主动说明依赖风险与分步推进的必要性。

---

## 2. Monorepo 目录结构与分发形态

### 2.1 源码仓库（pnpm workspace）

```text
rwkk/
├── docs/
│   └── ARCHITECTURE.md           # 本架构设计文档
├── packages/
│   ├── protocol/                 # 共享契约：WS/RPC 消息、YAML 1.2 + Zod Schema、门禁状态机类型
│   ├── eext-shell/               # 极薄 EasyEDA Pro 扩展源码（extension.json + dist/index.js + iframe/index.html）
│   ├── agent-daemon/             # 本地 Pi Agent 守护进程（HTTP/WS 服务、门禁调度器、三角色 Prompt、查芯片工具、更新器）
│   └── pinion-ui/                # Pinion 控制台（Next 16 + React 19，**只能跑在 Bun 上**：`bun:sqlite` 无法在 Node 加载）
│                                 # 被 pnpm-workspace.yaml 排除，自带 node_modules，不参与根 `pnpm run build`
├── scripts/
│   ├── bundle-release.mjs        # 统一构建脚本：编译全仓、构建控制台、下载便携 Bun，收拢到单一发布目录
│   ├── fetch-bun.mjs             # 下载官方便携版 Bun 并按 SHASUMS256.txt 校验 SHA-256
│   ├── launch-release.mjs        # 发布包启动器（→ release/scripts/launch.mjs）：拉起守护进程 + 包内 Bun 上的控制台
│   └── launch-pinion.mjs         # 仓库开发用启动器（`bun run dev`）
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

### 2.2 统一分发包布局（`release/`）

用户安装/更新的始终是这**同一个目录/分发包**：

```text
eda-pi-agent/
├── agent/                        # agent-daemon 编译产物 + 自更新器（不再内置前端静态资源）
│   ├── pi-home/                  # 隔离的 pi 配置与凭据目录
│   └── workspaces/               # 控制台默认工作目录
├── bun/                          # 便携版 Bun 运行时（bun.exe / bun + .bun-version），控制台只能用 Bun 跑
├── pinion/                       # Pinion 控制台（Next standalone：server.js + .next/static + 运行时依赖 + data/）
├── ext/
│   └── eda-pi-bridge.eext        # 同版本编译好的扩展包（永远位于相对路径 ./ext/ 下）
├── scripts/
│   ├── launch.mjs                # 启动器：按需拉起守护进程，用包内 Bun 跑控制台，健康检查通过后开浏览器
│   ├── register-protocol.ps1     # 注册 eda-pi:// 自定义协议（Windows）
│   └── register-protocol.sh      # 注册 eda-pi:// 自定义协议（macOS/Linux）
├── start-eda-pi.ps1              # 一键启动入口
└── manifest.json                 # 统一版本号 + bundledBunVersion / consoleRelativePath / launcherRelativePath
```

---

## 3. 通信协议与按需拉起机制

### 3.1 连接与拉起流程

```mermaid
sequenceDiagram
    participant U as 用户 (EasyEDA Pro)
    participant E as .eext 扩展壳 (openIFrame + index.js)
    participant OS as 操作系统 (eda-pi:// 协议)
    participant D as 本地 agent-daemon (Pi + HTTP/WS)

    U->>E: 点击顶栏菜单打开面板
    E->>E: openIFrame('/iframe/index.html')
    E->>D: 扫描本地端口 49620-49629 尝试连接 /ws/eext
    alt 本地守护进程未启动
        E->>OS: 触发 eda-pi://start?port=49620
        OS->>D: 拉起本地 agent-daemon
        E->>D: 自动重试连接成功
    end
    E->>D: handshake { shellVersion, protocolVersion, edaVersion }
    D-->>E: handshake_ack { ok, needsShellUpdate, eextRelativePath }
    E->>D: IFrame 加载 http://127.0.0.1:<port>/ (Web UI)
```

> **注**：使用 `SYS_WebSocket` 需要在 EasyEDA Pro **扩展管理器** 中为本扩展勾选 **「允许外部交互」**。

### 3.2 两类 WebSocket 通道

1. **EDA 桥接通道 (`/ws/eext`)**：连接 `eext-shell` 与 `agent-daemon`
   - `handshake` / `handshake_ack`：校验 `shellVersion` 与 `protocolVersion`，若 `.eext` 壳过旧，返回相对路径 `./ext/eda-pi-bridge.eext` 引导更新。
   - `eda_rpc_request`：`{ id, methodPath: "pcb_PrimitiveLine.create", args: [...], timeoutMs }`
   - `eda_rpc_response`：`{ id, ok, result?, error? }`
   - `eda_context_update`：上报当前打开的工程名、文档类型（`home` / `sch` / `pcb`）。
2. **UI 状态通道 (`/ws/ui`)**：供浏览器端 UI 连接 `agent-daemon`。原内嵌前端 `packages/web-ui` 已移除，当前无内置前端消费该通道（控制台 `packages/pinion-ui` 走自己的 HTTP/SSE 接口）。
   - `state_snapshot`：推送主会话、二级子会话树、任务门禁表、EDA 连接状态、版本状态。
   - `session_event`：流式推送指定会话（主会话或某个二级子会话）的消息增量、工具调用卡片、`waiting_user` 决策请求。
   - `ui_action`：用户在某个会话发消息、响应 `request_user_decision` 拍板、审批写画布操作、手动确认回传模块包、触发检查更新。

---

## 4. 任务门禁状态机与调度硬约束

### 4.1 单个任务（`Tn`）生命周期

```mermaid
stateDiagram-v2
    [*] --> pending: 编排输出任务门禁表
    pending --> selecting: 门禁放行，派发选型子会话
    selecting --> waiting_user: 子会话主动打断 (request_user_decision)
    waiting_user --> selecting: 用户直接拍板修改方案
    selecting --> selection_review: 子会话提交 circuit.yaml + evidence.md + plan_changes
    selection_review --> selecting: 编排或用户退回修订
    selection_review --> selection_locked: 编排验收通过 & 更新全局接口/计划
    selection_locked --> scripting: 派发脚本子会话 (同时允许下一任务进入 selecting)
    scripting --> waiting_user: 缺库/冲突主动询问用户
    scripting --> completed: 画布施工完成 + 网表/边界自检通过
```

### 4.2 调度器代码层硬门禁（`TaskGateScheduler`）

在 `agent-daemon` 中以代码强约束（不仅靠 Prompt）：
1. **选型并发硬上限 = 1**：当主会话下已有任意任务处于 `selecting` / `waiting_user` / `selection_review` 时，拒绝派发第二个选型子会话。
2. **总活跃子会话硬上限 = 2**：仅允许“上一模块已达 `selection_locked` 并进入 `scripting`”且“下一模块前置依赖已满足”时，开启下一模块的 `selecting`。
3. **前置依赖校验**：任务 `Tn` 声明 `dependsOn: ["T1"]` 且 `gateMode: "after_selection_locked" | "after_completed"`，未满足门禁前禁止派发。

---

## 5. 工作区落盘规范（YAML 1.2 + Zod 强校验）

所有设计过程文件落盘到目标工程（或工作区）下的 `.eda-agent/` 目录，采用 **YAML 1.2**（使用 `yaml` 包解析，避免 `ON`/`NO`/`0402` 类型误转）并经 `packages/protocol` 中的 Zod Schema 校验：

```text
.eda-agent/
├── plan.yaml                     # 全局任务门禁表 + 模块间接口约束
├── datasheets/                   # 本地缓存的芯片 Datasheet PDF
└── modules/
    └── T1-mcu-minimal/
        ├── circuit.yaml          # 器件表、引脚连线、对外接口、plan_changes
        └── evidence.md           # 手册本地路径、关键页码原文摘录、注意事项
```

### 5.1 `plan.yaml` 结构示例

```yaml
project: stm32-display-board
version: 1
tasks:
  - id: T1
    title: STM32F103C8T6 最小系统
    in_scope:
      - MCU 本体、复位电路 (NRST)、BOOT0/BOOT1 配置、8MHz/32.768kHz 晶振
    out_of_scope:
      - 3.3V 电源转换电路（留给 T3）
      - 屏幕 FPC 接口（留给 T2）
    depends_on: []
    gate_mode: after_selection_locked
    status: pending
    canvas_region: { x: 100, y: 100, width: 600, height: 450 }
  - id: T2
    title: ST7735 FPC 排线接口
    in_scope:
      - FPC 座子、SPI 信号映射、背光控制、电平匹配核对
    out_of_scope:
      - 主电源轨生成
    depends_on: [T1]
    gate_mode: after_selection_locked
    status: pending
  - id: T3
    title: MCU 与外设供电
    in_scope:
      - 根据 T1/T2 锁定后的电压与峰值电流预算设计电源轨
    out_of_scope: []
    depends_on: [T1, T2]
    gate_mode: after_selection_locked
    status: pending
```

### 5.2 `circuit.yaml` 结构示例

```yaml
task_id: T1
module: mcu_minimal
plan_changes:
  - "原定 8MHz 无源晶振配合两颗 20pF 电容，经查手册与负载电容核算调整为 18pF（已确认）"
ports:
  - { name: VDD_3V3, dir: power, spec: "3.3V / ~50mA typ" }
  - { name: GND, dir: power }
  - { name: SPI1_SCK, dir: out, spec: "PA5, 3.3V CMOS" }
  - { name: SPI1_MOSI, dir: out, spec: "PA7, 3.3V CMOS" }
components:
  - { ref: U1, part: STM32F103C8T6, lcsc: C8734, pkg: LQFP-48 }
  - { ref: Y1, value: 8MHz, lcsc: C115962, pkg: SMD3225-4P, note: "尽量靠近 OSC_IN/OSC_OUT" }
nets:
  VDD_3V3: [U1.9, U1.24, U1.36, U1.48]
  NRST:    [U1.7, R1.1, C1.1]
```

---

## 6. 补齐 Pi 查芯片与联网工具链

`agent-daemon` 基于 `pi` 的自定义工具注册能力，按角色动态注入工具集：

| 工具名 | 可用角色 | 功能说明 |
| :--- | :--- | :--- |
| `web_search` | 选型 | 可插拔搜索 Provider（支持 Tavily / Brave / Serper / SearXNG 环境变量配置） |
| `fetch_url` | 选型 | 抓取网页正文（过滤导航/脚本噪声） |
| `fetch_datasheet` / `read_pdf` | 选型 | 下载芯片 PDF 到 `.eda-agent/datasheets/`，按目录/关键词定向抽取指定页码（Pinout、电气参数、典型电路），禁止整本灌入上下文 |
| `search_lcsc_part` | 选型 | 查询器件型号、立创编号（`Cxxxx`）、封装与数据手册链接 |
| `eda_query` | 编排 / 选型 / 脚本 | 只读 RPC：查询当前工程信息、搜索 EDA 内部元件库符号与封装 |
| `eda_mutate` | **仅脚本** | 写入 RPC：放置器件、连线、放置网络标签、绘制模块边界框（支持按策略弹出 UI 审批确认） |
| `request_user_decision` | 选型 / 脚本 | 主动打断：将当前子会话切换至 `waiting_user`，展示证据与备选方案等待用户直接拍板 |
| `submit_module_packet` | 选型 | 校验并落盘 `circuit.yaml` + `evidence.md` + `plan_changes`，通知编排主会话验收 |
| `dispatch_subsession` | **仅编排** | 受 `TaskGateScheduler` 门禁保护的子会话派发接口 |

---

## 7. Web UI 信息架构

适配 EasyEDA Pro 悬浮窗尺寸的紧凑两栏布局：
1. **顶部状态栏**：当前 EDA 工程/文档标识、WebSocket 桥接状态灯、当前模型、**检查更新**（同步拉取本地端 + `./ext/eda-pi-bridge.eext`）。
2. **任务门禁进度条（可折叠）**：横向展示 `T1 → T2 → T3` 的门禁状态与依赖关系。
3. **左侧会话树（可折叠，~230px）**：
   - 主会话（编排）
   - 挂靠二级子会话列表：`🔎 [选型] Tn` / `⚙️ [脚本] Tn`，带状态徽章（`运行中` / `待你拍板 ●` / `待验收` / `已完成 ✓`）。
4. **右侧交互主区**：
   - 切换任意主/子会话即可查看完整上下文并直接对话；
   - 当子会话处于 `waiting_user` 时，顶部置顶 **「人工决策卡片」**（展示冲突点、手册证据摘录、备选方案按钮与自定义输入）；
   - 右上角提供 **「产物抽屉」**，随时预览/编辑 `plan.yaml`、`circuit.yaml` 与 `evidence.md`。

### 7.1 PCB 外围整理（M3e-1，独立本机工作台）

`/pcb-layout` 由 Pinion 顶栏或 Electron 快捷键打开。它走本机同源 HTTP，不经过 Agent 对话或旧版扩展桥：

1. Pinion SDK → `POST /api/eda/pcb/layout` → daemon `createPcbLayout`。用户指定可视窗口，`withCanvasLock` 串行访问画布，`lceda-pro` 读取当前 PCB，不替用户切板。
2. `scene.ts` 采集焊盘、封装、板框和障碍物。`peripheralScope.ts` 识别主件与候选，`peripheralPlan.ts` 比较姿态，`peripheralPolicy.ts` 独立复核。归属切换用缓存快照重算，只替换一次性票据，不延长有效期。
3. 确认时仅接收票据和方案选择，不接收客户端坐标。daemon 重采样并重算，画布脚本核对基线和移动权限后才成组执行、回读。没有自动保存、重试或自动撤销。

局部整理不依赖 `.eext` 或模型；[隔离实验](./M2C-PCB-PROBE.md)不属于生产写入路径。详细边界见[摆件与验收文档](./M3A-PCB-PLACEMENT-IR.md)。

---

## 8. 统一构建与默认桌面安装包发行闭环

1. **统一版本号**：根目录 `package.json` 维护统一版本（`bun run version:check` 校验全仓 7 处清单锁步），构建时写入 `release/manifest.json`。
2. **默认一键发行**：`bun run release` = `bun run release:runtime`（编译 `protocol` → `agent-daemon` + `scripts/bundle-release.mjs` 精简运行时、构建 `pinion-ui` standalone、准备便携 `bun.exe` 与离线 Embedding/Reranker 模型）+ `bun run build:desktop` + `scripts/pack-release.mjs`（调用 `electron-builder` 离线封装标准桌面安装包并输出到 `release/dist/`）：
   - `scripts/prune-runtime.mjs` 负责跨平台二进制裁剪与安全瘦身（剔除 `onnxruntime-web`、非目标平台 `onnxruntime-node`/`koffi`、`@img/sharp-*` 轻量桩、`pdf-lib`/`pdfjs-dist` 冗余构建、`.map`/`.d.ts`、Pinion 泄露源码及 Electron 多余语言包），`agent/node_modules` 与桌面壳共享同一精简管线；
   - `packages/desktop/scripts/stage-runtime.cjs` 离线部署精简运行时、内置零 Python `ort_worker.mjs` + `onnxruntime-node`（DirectML GPU / CPU）、离线 Embedding/Reranker 引擎、Rust `eda-core-cli`、嘉立创桥接扩展 `.eext` 及默认原生 `anymd` `mcp.json`，零网络依赖；
   - 最终产出标准桌面发行安装包 `release/dist/JLC-EDA-Pi-Agents-<version>-win-x64-setup.exe`（Linux 为 `.deb`，另保留可选 `--portable` 便携打包开关）及 `release/dist/SHA256SUMS.txt`，同步写入 `release/manifest.json`（含 `distribution: "electron-installer"`、`runtime: "bun"` 与 `installerArtifact` 摘要）。
3. **零 Node / 零 Python 启动与数据目录隔离**：
   - 桌面壳、`agent-daemon`、`pinion/server.js`、Pi 子进程、7 个自研 ONNX 神经模型（`ort_worker.mjs` + `onnxruntime-node` DirectML/CPU）、离线 RAG 引擎（`embeddinggemma-2-ONNX` + `gte-multilingual-reranker-base`）与 `pdf_reader` MCP 全部运行在内置 `bun.exe` / 原生二进制上，安装完成直接双击桌面快捷方式打开，不依赖系统 Node.js、pnpm 或 Python（仅 NVIDIA CUDA 高级加速可选配置 Python）；
   - 安装目录仅放只读程序与大体积模型资产，用户可写数据默认隔离存放在 `%APPDATA%\JLC EDA-Pi Agents`（跨升级/卸载保留，且不重复拷贝数百 MB 只读模型）；若在程序同目录放置 `portable.txt` 或 `EDA-Pi-Data/` 目录也可按需切换为绿色便携数据目录。
   - 若仅需纯浏览器无桌面壳启动，可在 `release/` 目录运行 `start-eda-pi.cmd` / `start-eda-pi.ps1` / `start-eda-pi.sh`（同样完全使用内置 `bun` 运行时）。
