---
lesson_id: sch-audit-boundary-spec
kind: guideline
title: "原理图审图体检、动刀边界、渲染预算与报告规范"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["审图","audit","eda_sch_audit","eda_sch_tidy","渲染预算","动刀边界","DRC","dnp","audit-report"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 原理图审图体检、动刀边界、渲染预算与报告规范

> 适用场景：审图审计员执行单页或全工程体检、判断哪些问题需要动手整修、控制看图次数并出具 `.eda-agent/audit-report.md` 时查阅。

## 1. 体检先行与硬指标
- 先调一次 `eda_sch_audit(scope="page"|"project", page?, compare_blueprints=true, run_drc=true)`，必要时 `read` 相关 `circuit.yaml` / `design.md`。
- 重点关注真正影响电气或可读性的硬指标：`drc_errors`、`blueprint_hard_issues`、`out_of_sheet`、`overlapping_cluster_pairs`、`wire_intrusion_issues`、`dangling_ports`、`electrical_intent_errors`。

## 2. 渲染预算硬上限（单页 2~4 张，禁止切片连拍）
- `eda_render_schematic` 默认输出纯白底高清 PNG。
- 单页上限：**1 张整页 `mode="full"`** + 最多 **1~2 张确实有疑点的局部 `region` 放大图** + 若动手整修过最多 **1 张复核图**（总计 **≤ 4 张/页**）。严禁对正常区域连续切片截 5 张以上。

## 3. 动刀边界与直接放行清单（抓大放小，严禁显微镜强迫症）
- **直接放行（不要动线）**：
  - 0 DRC、0 蓝图硬伤、整页可读（原理图只为易懂易读，不按 PCB 紧贴思维挑刺）；
  - 顶部边缘地脚（如 Type-C/IC/排针顶脚）或干线上方竖放器件的朝上 `180°` GND 零交叉逃逸；
  - 蓝图对账以**引脚拓扑连通等价**为准，同页物理直连的局部内部节点保留自动网名（`$1Nxx`）完全合格，严禁判 P1 逼补贴网络标号；
  - 旗标文字轻微挨近蓝色虚线模块外框时，优先仅跑 `eda_sch_tidy(operations=["sync_frames"])` 扩框或记 P2，**严禁为此挪动已连好的电源/地旗标**（极易改出浮空 DRC）。
- **当场批量修净**：
  - 器件出框/压标题栏、器件本体重叠、导线横穿器件本体（`wire_intrusion_issues`）、跨模块虚线框拉飞线（未用 `NetPort` 解耦）、模块框贴死/导线横穿标题副标题、物理导线上残留不必要可见网络名、短路/断网、明显麻花绕线、裸脚尖零引出直折穿字、朝下倒置电源旗标（VCC/VDD）、网络标签压盖器件/引脚数字或竖线穿端口文字、悬空 `NET` 网络标号天线（跨区普通信号应改用 `ports` 网络端口）、严重文字叠压看不清、0 脚孤立废线。
  - 优先合并批量调 `eda_sch_tidy` 或 `eda_sch_edit` + `eda_sch_connect` 一次修完；**绝对红线：严禁增删 BOM 器件、严禁换料或改变电路拓扑**；改动后必复跑 1 次 `eda_sch_audit(compare_blueprints=true, run_drc=true)` 确保 0 差异、0 DRC。
- **溢页优先扩图、真需拆页才打断用户**：若 `eda_sch_tidy(dry_run=true)` 实测 `sheet_overflow: true` 且当前图幅小于 A2（如 A4/A3），优先直接调用 `eda_sch_edit(action="update_page", page_properties={ page_size: suggested_sheet_size, show_title_block: false })` 扩大图幅并关闭明细表后重试整修；仅在扩图仍溢页或确需把独立模块拆分至新页时，才 `ask_user` 请用户拍板。

## 4. 硬件工程复核与 4 节审计报告
- 核对电源域、关键保护（如 USB-C `CC1/CC2`、TVS 极性、防反接/保护板）、LDO/DC-DC 滤波回路、跨页端口配对（拼写一致）；准确识别并尊重 `dnp: true` / `[DNP]` 预留兼容件，不误报短路。
- 调用 `submit_artifact(audit_scope, target_page?, verdict, report_md, summary)` 落盘 `.eda-agent/audit-report.md`，固定 4 节：
  1. **审计总评**：结论（`pass` / `pass_with_warnings` / `fail`）、覆盖图页、DRC 与蓝图一致性；
  2. **本次整修记录**：执行的整修/重布（若无写“画面清爽，无需动刀”）与网表复核结果；若观察到疑似用户人工微调，简述报备即可；
  3. **分级问题清单**（仅列剩余需上游处理项，标明归属 `task_id`/角色）：`P0` 阻断 / `P1` 建议返工 / `P2` 美观润色；
  4. **下一步建议**：直接放行或最小返工动作。
