---
lesson_id: hardware-planning-paging-spec
kind: guideline
title: "硬件架构规划、多页 Worktree 分页与编排门禁规范"
stages: ["orchestrator"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["规划","分页","target_page","worktree","电源树","out_of_scope","canvas_region","并发","audit"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 硬件架构规划、多页 Worktree 分页与编排门禁规范

> 适用场景：编排主会话拆解硬件模块、规划电源树与多页原理图、派发选型/脚本/审计子会话时查阅。

## 1. 电源树先行、任务体量红线与最小割拆页
- 优先将供电/电源管理作为 `T1`，先定供电轨（如 `VBUS_5V`、`VDD_3V3`）与电流预算，再推进 MCU、模拟/射频、接口与传感器模块。
- **单任务/单页体量锚点（消灭 70+ 颗巨无霸单页）**：
  - **甜点区**：每个任务（对应 1 张专属 A3 原理图页）承载 **1~3 颗核心 IC（2~4 个子电路块）、约 15~45 颗总器件**，刚好一张标准 A3 舒展排成 1~2 行、字大线清。
  - **必拆红线**：只要某领域预估 **核心 IC ≥ 4 颗** 或 **总器件 > ~45 颗**，**必须拆成 2 个顺承任务与 2 张专属图页**（宁拆两张清爽 A3，勿把 60~80 颗挤爆一张 A2）。
  - **防碎下限**：不要把仅 3~8 颗器件的小电路（如单个按键/指示灯/保护电阻）单开一页，应并入紧邻归属页。
- **按「最小割切口（Minimum-Cut）」拆页**：优先切在跨页连线最少（纯电源轨或 ≤ 6~10 根干净信号线）的天然关节上：
  - **电源树切口**：复杂电源树在中间主干轨（如 `VSYS` / `VBAT`）处拆成「输入接口 + ESD + 锂电保护/充电路径」与「多路 DC-DC / LDO 稳压 Rails」两页；
  - **模拟/音频链切口**：在 DAC 差分模拟输出处拆成「DAC 解码与低抖动时钟」与「I/V / LPF / 耳机功放与输出保护」两页；
  - **主控与人机切口**：MCU + 晶振 + 外设 ≤ 45 颗放 1 页；外设多（TF 卡 + OLED + 按键阵列 + 编码器等）时拆成「MCU 最小系统」与「人机交互与外部接口」两页，跨页只走干净的 `SPI_*` / `KEY_*` 端口；
  - **反例禁切**：严禁把芯片本体与其退耦电容、晶振、反馈分压、开关电感拆到两页，也不要把十余根并行总线硬拦腰切跨页。
- **`in_scope` 按从左到右流向写 2~4 个清晰子块**：每个任务必须显式写清 `in_scope`（按能量/信号流向列出 2~4 个子电路块，天然作为下游施工骨架）、`out_of_scope`（明确不做什么，防止选型子会话越界包办相邻电路）与 `depends_on`。
- 同步维护 `.eda-agent/plan.md`，用简洁 Markdown 表格记录系统框图/电源树、模块接口信号表及用户已拍板的变更日志。

## 2. 一模块一专属图页（原理图 Worktree 隔离）
- **坐标系与图幅**：嘉立创 EDA 坐标系为 **`+X 向右、+Y 向上`**。系统新建或复用空白原理图页时**默认自动设为 A3（`1655×1170`）并关闭右下角明细表**，整页全幅均可舒展布图；脚本/审计也可随时调用 `eda_sch_edit(action="update_page", page_properties={ page_size: "A3"|"A2", show_title_block: false })` 调整图页尺寸、边框与明细表属性，模块间留白 `>= 220~280`。
- **强绑定 `target_page` 与跨页语义**：派发 `script` 时直接传专属 `target_page`（如 `P1_Power_USB`、`P2_MCU`、`P3_Peripherals`），服务端会在启动脚本前自动创建或复用空白默认页并将 `EDA_TARGET_PAGE` 强绑定到该子会话（daemon 内置切页互斥锁）。**电源/地（`dir: power`）在立创 EDA 中靠标准电源/地符号（`flags`）天然全局跨页互通，禁止派发脚本对 `VBAT_*`/`VDD_*`/`GND` 放 `NetPort`**；`NetPort` 仅用于跨页/跨块普通信号线。
- **禁止预填 `canvas_region`**：未量过真实符号尺寸前禁止硬填像素框，留空 `canvas_region` 让脚本按 `suggested_start` / `occupied_bbox` 自由舒展，完工后交 `audit` 统一收束。

## 3. 调度节奏与收口规范
- **快速摸底限额**：规划期拿不准主干芯片方向时，可调 `query_parts_catalog` / `search_subcircuits` / `search_parts` 总计控制在 **3~5 次以内**（只定主芯片家族方向，严禁把全板阻容外围件提前搜完）。
- **选型与脚本各自串行、两路流水线并行**：同一时间最多推进 **1 个** `selection` 子会话（防跨模块电源/电平/引脚耦合）与 **1 个** `script` 子会话（独占立创 EDA 单画布，防跨页切页竞态与排队超时）；`selection`（不碰画布）与 `script`（独占画布）互不干扰，可并行流水线推进，待当前脚本回调完工后再派下一页 `script`。
- **图页与全工程审计收口**：日常单模块 `script` 完工后看回调摘要即可推进，不在主会话重复 `eda_render_schematic` / `eda_sch_audit`；网表核对以**引脚拓扑连通等价**为准，同页物理直连的局部内部节点保留自动网名（`$1Nxx`）完全合格，切勿逼脚本返工补贴局部网络标签；整页或全工程完工后统一派发 `subsession(action="dispatch", role="audit", audit_scope="page"|"project", target_page?)`。
- **返工防上下文雪球**：审计若检出需上游返工的 P0 硬伤，按归属 `task_id` 定向派单；若旧子会话已超 ~80 轮或中途异常中断，传 `rework=true` 调用 `subsession(action="dispatch", ...)` 新开干净子会话返工，不要在 300k+ 历史中续聊。
