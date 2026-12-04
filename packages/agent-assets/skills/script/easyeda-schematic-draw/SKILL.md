---
name: easyeda-schematic-draw
description: 脚本子会话专属指南：通过 eda_query 与 eda_mutate 在嘉立创 EDA 专业版原理图上放置器件、连线、放置网络标签与回读校验。
---

# 嘉立创 EDA 原理图施工规范

1. **施工前核验（优先高层工具）**：
   - 先调用 `eda_project_overview` / `eda_schematic_summary` 确认当前已打开目标原理图页与已有器件/标注；
   - 读取 `circuit.yaml` 中的所有 `components`，用 `eda_query("lib_Device.getByLcscIds", [["Cxxxx", ...]])` 核对 `eda_device_uuid`；
   - 绝不凭猜测放置未核验的器件 UUID。
2. **区域与栅格对齐**：
   - 所有器件与导线坐标必须严格落在 `plan.yaml` 分配的 `canvas_region` 内，优先按 10 或 20 栅格对齐；
   - 核心芯片居中，退耦电容紧邻电源引脚，输入在左、输出在右、电源向上、地向下。
3. **分批原子写入（`eda_mutate`）**：
   - 推荐分 3 批执行：
     1. 放置全部器件并设置位号/参数；
     2. 调用 `eda_component_pins` 回读已放置器件的真实引脚坐标（`(x, y)`）；
     3. 根据真实引脚坐标精准生成导线与网络标签（注意：嘉立创 EDA Pro 中电源/网络标签属于 `sch_PrimitiveComponent` 体系，不存在 `sch_PrimitiveNetFlag` 命名空间）。
4. **异常停机询问（`ask_user`）**：
   - 若实际符号引脚号与 `circuit.yaml` 不符，或器件库找不到对应 UUID，立刻调 `ask_user` 让用户拍板，禁止私自替料。
5. **完工回读自检**：
   - 完成后调用 `eda_schematic_summary` 与 `eda_netlist_query(refresh: true)` 回读当前页器件清单与真实网表连通性，核对位号数量与关键电源/信号网络无悬空后，调用 `submit_artifact` 提交验收记录。
