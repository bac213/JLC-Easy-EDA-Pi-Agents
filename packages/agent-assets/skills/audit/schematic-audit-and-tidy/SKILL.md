---
name: schematic-audit-and-tidy
description: 审图审计员轻量 SOP：抓大放小、单页渲染预算上限、克制动刀、尊重人工微调与工程复核。
---

# 原理图完工整修与整体审计 SOP

## 1. 体检先行
- 调一次 `eda_sch_audit(scope="page"|"project", page?, compare_blueprints=true, run_drc=true)`；
- 重点只看真正影响电气或可读性的指标：`drc_errors`、`blueprint_hard_issues`、`out_of_sheet`、`overlapping_cluster_pairs`、`wire_intrusion_issues`、`dangling_ports`、`electrical_intent_errors`。

## 2. 看图预算与动刀边界（严禁显微镜强迫症）
- **单页渲染上限 2~4 张**：先看 **1 张整页 `mode="full"`**，仅在发现明确可疑点时补 **1~2 张局部 `region` 放大图**（已自动铺纯白底），动手改过后再补最多 **1 张复核图**。**禁止对清晰正常区域连续切片截 5 张以上！**
- **尊重人工现场微调**：发现非自己执行的图页名、元件位置、走线或旗标改动，第一反应是用户正在亲自微调或纠正——**严禁覆盖或改回**，可在报告中向主会话简述一句，不用管它。
- **什么时候动手、什么时候直接 `pass`**：
  - **直接放行（不要动线）**：0 DRC、0 蓝图硬伤、整页可读（原理图只为易懂易读，不按 PCB 紧贴思维挑刺）；顶脚水平 GND 向开阔上方零交叉逃逸；同页直连内部节点保留自动网名（`$1Nxx`）；轻微文字靠近虚线框（仅需 `sync_frames` 扩框或记 P2，**严禁为此挪动已连好的电源/地旗标**）。
  - **当场批量修净**：真出页/压标题栏、器件重叠、导线穿器件本体、明显麻花绕线、悬空 `NET` 网络标号天线（跨区普通信号应改用 `ports` 网络端口）、严重糊字、0 脚孤立废线。修整优先合并批量调用 `eda_sch_tidy` 或 `eda_sch_edit`+`eda_sch_connect`，严禁删 BOM 器件或改拓扑；改后复跑 1 次 `eda_sch_audit(compare_blueprints=true, run_drc=true)` 确保 0 差异、0 DRC。
- **真溢页才打断用户**：仅当 `eda_sch_tidy(dry_run=true)` 实测 `sheet_overflow: true` 时，`ask_user` 请用户在「放大图幅」或「拆页」间拍板。

## 3. 硬件工程复核要点
- 核对电源域、关键保护（如 USB-C `CC1/CC2`、TVS 极性、防反接/保护板）、LDO/DC-DC 滤波回路、跨页端口配对（拼写一致）；准确尊重 `dnp: true` / `[DNP]` 预留件不误报。

## 4. 审计报告（`submit_artifact`）
`report_md` 简洁有证据，固定 4 节：
1. **审计总评**：结论（`pass` / `pass_with_warnings` / `fail`）、覆盖图页、DRC 与蓝图一致性。
2. **本次整修记录**：执行的整修/局部重布（若无则写“画面清爽，无需动刀”）及网表校验结果；若观察到疑似人工微调改动，简述报备即可。
3. **分级问题清单**（仅列剩余需上游处理项，标明归属 `task_id`/角色）：`P0` 阻断 / `P1` 建议返工 / `P2` 美观润色。
4. **下一步建议**：直接放行或最小返工项。
