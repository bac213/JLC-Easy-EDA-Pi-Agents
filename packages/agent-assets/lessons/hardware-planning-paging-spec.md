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

## 1. 电源树先行与反面边界
- 优先将供电/电源管理作为 `T1`，先定供电轨（如 `VBUS_5V`、`VDD_3V3`）与电流预算，再推进 MCU、模拟/射频、接口与传感器模块。
- 每个任务必须显式写清 `in_scope`（做什么）、`out_of_scope`（明确不做什么，防止选型子会话越界包办相邻电路）与 `depends_on`。
- 同步维护 `.eda-agent/plan.md`，用简洁 Markdown 表格记录系统框图/电源树、模块接口信号表及用户已拍板的变更日志。

## 2. 一模块一专属图页（原理图 Worktree 隔离）
- **坐标系与图幅**：嘉立创 EDA 坐标系为 **`+X 向右、+Y 向上`**（A4 为 `1165×825`，右下角标题栏 `y=25..190`）。单张 A4 最多舒适放 **1~2 个功能模块**；模块 `>= 3` 个时直接规划多页（或选用 A3/A2/A1 大图幅），模块间留白 `>= 220~280`。
- **强绑定 `target_page`**：派发 `script` 时直接传专属 `target_page`（如 `P1_Power_USB`、`P2_MCU`、`P3_Peripherals`），服务端会在启动脚本前自动创建或复用空白默认页并将 `EDA_TARGET_PAGE` 强绑定到该子会话（daemon 内置切页互斥锁）。跨页普通信号用同名 `NetPort`，电源/地用标准 `flags` 天然互通。
- **禁止预填 `canvas_region`**：未量过真实符号尺寸前禁止硬填像素框，留空 `canvas_region` 让脚本按 `suggested_start` / `occupied_bbox` 自由舒展，完工后交 `audit` 统一收束。

## 3. 调度节奏与收口规范
- **快速摸底限额**：规划期拿不准主干芯片方向时，可调 `query_parts_catalog` / `search_subcircuits` / `search_parts` 总计控制在 **3~5 次以内**（只定主芯片家族方向，严禁把全板阻容外围件提前搜完）。
- **选型严格串行，异页脚本可并行**：同一时间最多推进 **1 个** `selection` 子会话防耦合；多个已完成 `selection_locked` 且绑定**不同 `target_page`** 的 `script` 子会话可安全并行派发。
- **图页与全工程审计收口**：日常单模块 `script` 完工后看回调摘要即可推进，不在主会话重复 `eda_render_schematic` / `eda_sch_audit`；整页或全工程完工后统一派发 `subsession(action="dispatch", role="audit", audit_scope="page"|"project", target_page?)`。
- **返工防上下文雪球**：审计若检出需上游返工的 P0 硬伤，按归属 `task_id` 定向派单；若旧子会话已超 ~80 轮，新开子会话返工而不要在 300k+ 历史中续聊。
