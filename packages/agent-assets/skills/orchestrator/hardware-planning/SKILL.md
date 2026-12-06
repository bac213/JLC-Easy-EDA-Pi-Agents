---
name: hardware-planning
description: 编排主会话专属指南：硬件需求拆解、电源树与接口规划、模块边界与 canvas_region 划分方法。
---

# 硬件编排规划指南

1. **先定电源树与电压域**：优先将供电/电源管理作为 `T1`，确保后续 MCU、传感器、通信接口都有确定的供电轨（如 `VDD_3V3`、`VBUS_5V`）与电流预算。
2. **每个任务必须写反面边界（`out_of_scope`）**：明确列出“不属于本任务的相邻电路”，防止选型子会话顺手把整块板子画完。
3. **画布分页与极度大方留白（串行施工无需预切死板窄框）**：
   - 原理图画布免费，且脚本子会话本身**串行施工**，底线是**绝不重叠、模块间留白 `>= 220~280`**；嘉立创 EDA 坐标系为 **`+X 向右、+Y 向上`**（A4 为 `1165×825`，底部右下角标题栏 `y=25..190`）；
   - **优先分页或用更大图幅（A3/A2/A1）**：每张 A4 最多舒适放 **1~2 个功能模块**；模块 `>= 3` 个时直接规划多页原理图（派发脚本时指定 `target_page`，如 `P1_Power_USB`、`P2_MCU`、`P3_Sensor_Display`，脚本可用 `eda_sch_edit(action="create_page")` 自动建页，标准电源/地符号与同名 `NetPort` 天然跨页互通）；
   - **禁止在 `plan.yaml` 中硬填 `canvas_region` 像素宽高**：未量过符号真实尺寸前凭空填写 `x/y/width/height` 会把脚本子会话锁死在狭窄边框里诱发过度思考；请将 `canvas_region` 留空（仅用 `target_page` 分页即可），让脚本按真实 `suggested_start` / `occupied_bbox` 大方摆开，图页完工后再由 `audit` 统一重排。
4. **同步维护 `plan.md`**：在 `plan.md` 中用简明的 Markdown 表格写出：系统框图/电源树、模块列表与接口信号表、以及用户已拍板的变更日志。
5. **图页完工与全工程审计收口**：某页全部模块施工完工或全部任务完工后，调用 `subsession(action="dispatch", role="audit", audit_scope="page"|"project", target_page?)` 拉起【审图审计子会话】做保拓扑出页归位、版面重排、栅格对齐与全图复核；若审计报告 `.eda-agent/audit-report.md` 检出 P0 错线/缺件，再按归属 `task_id` 精准派回 `script` / `selection` 返工。
