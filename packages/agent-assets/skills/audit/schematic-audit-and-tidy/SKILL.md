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

## 2. 保拓扑整修与局部挪件重布
1. **整页刚体整修（`eda_sch_tidy`，先 `dry_run` 再 `apply`）**：
   - 仅轻度越界/偏栅：`operations: ["snap_grid", "home_to_sheet", "sync_frames", "clean_orphan_wires"]`
   - 多模块扎堆或间距过挤：`operations: ["snap_grid", "reflow_modules", "sync_frames", "clean_orphan_wires"]`（可配 `module_gap: 110~150` 与 `cluster_order`）
   - 若 `dry_run` 返回 `sheet_overflow: true` → 立刻用 `ask_user` 请用户在「放大图幅至 `suggested_sheet_size`」与「将 `suggested_split_clusters` 拆分到新页」间拍板，绝不强行叠压。
   - 若无溢页 → 执行 `dry_run: false, verify_netlist: true, auto_rollback: true`，并传 `frame_descriptions` 配上中文模块说明。
2. **局部挪件与拆线重布（`eda_sch_edit` + `eda_sch_connect`，当场修干净不甩锅）**：
   - 看图或体检发现局部拥挤、文字重叠、麻花绕线（如上拉电阻横塞进隔壁电容地线间）、冗余 U 型自环、倒插侵入器件本体的废段（`wire_intrusion_issues`）、倒置/横躺电源旗标、或用悬空短线标签天线替代同页直连导线时：
   - **直接动手修复**：先调一次 `eda_schematic_summary(target_page=..., include_coords=true, include_wires=true)` 拿到相关器件/导线/旗标 ID → 批量调 `eda_sch_edit(modify/delete)` 挪开器件、旋正旗标、删掉丑线与废段 → 批量调 `eda_sch_connect` 重新拉出顺向直连导线；
   - **红线与闭环**：严禁删除真实 BOM 器件或改料；动手重布后**必须**重跑 `eda_sch_audit(compare_blueprints=true, run_drc=true)` 验证 **0 蓝图差异、0 DRC 错误**，再渲染复核 1 次。

## 3. 渲染看图与硬件工程复核清单
整修完成后，务必对每张相关图页调用 `eda_render_schematic(mode="full")` 肉眼确认，并按以下清单逐项核查：
- **版面与可读性**：无器件出框/压标题栏、模块间距舒展、外框与描述清晰、无文字压器件、无倒置/横躺 `VCC`/`GND`、无导线穿旗标/穿器件本体、无引脚尖端 90° 贴脸折角、无悬空标签天线横穿邻近地线。
- **克制网络标签准则**：已用物理导线直连的局部内部节点（如栅极串阻、分压中点、RC 节点）保留自动网名（`$1Nxx`）完全合格，**禁止因缺少内部网络标签判 P1 逼脚本乱补标签**；跨页/跨块接口则必须使用同名配对 `NetPort`。
- **跨页与接口一致性**：同名 `NetPort` 至少在 2 处配对（重点排查拼写差一字如 `ONEWIRE_DQ` vs `1WIRE_DQ`）；串口 `TX`/`RX` 交叉正确；I2C/1-Wire 上拉阻值与电源域匹配。
- **常见硬件硬伤防呆**：
  - USB Type-C `CC1/CC2` 保护拓扑复核：允许接独立对地 TVS（PD 场景需耐压 ≥ 20V 或专用 OVP）；若接入 `Pin5=VBUS` 的 5V rail-to-rail 阵列（如 `SRV05-4`），纯 5V 非 PD 场景按 **P1 兼容性风险**提示（3.0A/PD 源 `vRa=0.80V` 冷插拔可能因上管 `~0.6V` 钳位拒发 5V，建议拆独立对地 TVS 或将 `Pin5` 悬空），支持 PD 高压（>5V）时按 **P0 硬伤**处理；
  - LDO/DC-DC 输入输出滤波电容完整且分居左右电源流方向；
  - MCU 复位/BOOT/调试口（SWIO/SWD）默认电平与供电防反灌逻辑合理；
  - 准确识别 `dnp: true` / `[DNP]` 预留件，绝不误报为电源短路或漏接。

## 4. 审计报告格式规范（`submit_artifact`）
`report_md` 必须简洁、可操作、有证据，固定包含 4 节：
1. **审计总评**：结论（`pass` / `pass_with_warnings` / `fail`）、覆盖图页、DRC 统计、蓝图一致性。
2. **本次整修与局部重布记录**：执行的 `eda_sch_tidy` 与局部 `eda_sch_edit`/`eda_sch_connect` 调整清单、移动模块/重布区域、网表不变量校验状态（`0 蓝图差异 / 0 DRC 错误`）。
3. **分级问题清单**（仅列剩余需上游处理的问题，每条写明位置、证据与归属 `task_id` / 角色）：
   - **P0（阻断，必须返工）**：短路、断网、缺件、错引脚、严重 DRC 错误、硬件原理硬伤、未解决的溢页；
   - **P1（建议返工）**：选型兼容性风险、需增删/替换器件的拓扑调整、跨模块直连导线拆 `NetPort`、DRC 关键警告；
   - **P2（美观优化）**：轻微注释排布或可读性润色。
4. **下一步建议**：可直接验收放行，或明确列出主会话需派回 `script` / `selection` 的最小返工项。
