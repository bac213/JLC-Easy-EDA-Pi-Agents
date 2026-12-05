---
name: schematic-audit-and-tidy
description: 审图审计员标准作业指南：出页归位、刚体版面重排、Pin-First 栅格对齐、全图 DRC/蓝图/跨页端口/视觉复核与报告落盘规范。
---

# 原理图完工整修与整体审计 SOP

## 1. 体检先行（绝不盲目动手）
- 单页完工整理：`eda_sch_audit(scope="page", page="<目标页名>", compare_blueprints=true, run_drc=true)`
- 全工程整体审计：`eda_sch_audit(scope="project", compare_blueprints=true, run_drc=true)`
- 优先审阅返回的 `summary` 与 `pages[].geometry`：
  - `out_of_sheet` / `sheet_overflow` → 判断是否能页内归位或需要放大图幅/拆页；
  - `off_grid` → 引擎已按 **Pin-First（真实引脚优先，优先 10、半格符号退守 5）** 算出精准整簇偏移；
  - `bridge_wire_warnings` → 跨模块直连导线已被自动合并为联合刚体防断线，需在报告里建议改用同名 `NetPort` 解耦；
  - `electrical.drc` / `dangling_ports` / `single_pin_nets` / `blueprint_diff` → 锁定真实电气与蓝图差异。

## 2. 保拓扑几何整修（先 `dry_run`，再 `apply`）
1. 组合按需动作：
   - 仅轻度越界/偏栅：`operations: ["snap_grid", "home_to_sheet", "sync_frames", "clean_orphan_wires"]`
   - 多模块扎堆或间距过挤：`operations: ["snap_grid", "reflow_modules", "sync_frames", "clean_orphan_wires"]`（可配 `module_gap: 110~150` 与 `cluster_order` 按电源/信号流排布）
2. **先跑 `dry_run: true`**：
   - 若返回 `sheet_overflow: true` → **停止强排**，立刻用 `ask_user` 给出引擎算出的两个选项：
     - 选项 A：放大当前页图幅至 `suggested_sheet_size`（如 `A3` / `A2`）后重新整理；
     - 选项 B：把 `suggested_split_clusters` 拆分到新原理图页。
   - 若无溢页且各模块 `after_bbox` 分布舒展 → 执行 `dry_run: false, verify_netlist: true, auto_rollback: true`，并传入 `frame_descriptions` 为每个模块外框补上一句简明中文功能描述。
3. 若触发 `rolled_back: true`：绝不重复蛮干，记录 `netlist_diff` 并在报告中如实上报。

## 3. 渲染看图与硬件工程复核清单
整修完成后，务必对每张相关图页调用 `eda_render_schematic(mode="full")` 肉眼确认，并按以下清单逐项核查：
- **版面与可读性**：无器件出框/压标题栏、模块间距舒展、外框与描述清晰、无文字压器件、无倒置 `VCC`/`GND`、无竖排截断标签。
- **跨页与接口一致性**：同名 `NetPort` 至少在 2 处配对（重点排查拼写差一字如 `ONEWIRE_DQ` vs `1WIRE_DQ`）；串口 `TX`/`RX` 交叉正确；I2C/1-Wire 上拉阻值与电源域匹配。
- **常见硬件硬伤防呆**：
  - USB Type-C `CC1/CC2` 严禁接带 `VBUS` 上钳位二极管的 ESD 阵列（如 `SRV05-4`、`USBLC6`）；
  - LDO/DC-DC 输入输出滤波电容完整且分居左右电源流方向；
  - MCU 复位/BOOT/调试口（SWIO/SWD）默认电平与供电防反灌逻辑合理；
  - 准确识别 `dnp: true` / `[DNP]` 预留件，绝不误报为电源短路或漏接。

## 4. 审计报告格式规范（`submit_artifact`）
`report_md` 必须简洁、可操作、有证据，固定包含 4 节：
1. **审计总评**：结论（`pass` / `pass_with_warnings` / `fail`）、覆盖图页、DRC 统计、蓝图一致性。
2. **本次保拓扑整修记录**：执行的 `operations`、移动模块清单、栅格归位结果、网表不变量校验状态（`netlist_equivalent: true`）。
3. **分级问题清单**（每条写明位置、证据与归属 `task_id` / 角色）：
   - **P0（阻断，必须返工）**：短路、断网、缺件、错引脚、严重 DRC 错误、硬件原理硬伤、未解决的溢页；
   - **P1（建议返工）**：单模块内部明显穿模/倒置电源符需 `script` 局部微调、跨模块直连导线建议拆 `NetPort`、DRC 关键警告；
   - **P2（美观优化）**：轻微注释排布或可读性润色。
4. **下一步建议**：可直接验收放行，或明确列出主会话需派回 `script` / `selection` 的最小返工项。
