---
name: easyeda-schematic-draw
description: 脚本子会话专属指南：通过 eda_sch_place / eda_sch_connect / eda_sch_edit 在嘉立创 EDA 专业版原理图上分块摆放、避障连线、顺线挂旗标与回读自检。
---

# 嘉立创 EDA 原理图施工规范

1. **施工前核验（先读蓝图再预览几何）**：
   - 先读 `.eda-agent/plan.yaml` 与 `.eda-agent/modules/<task_id>/circuit.yaml`、`design.md`；
   - 调用 `eda_schematic_summary` 确认当前页图框与 `+X 向右、+Y 向上` 安全区（底部右下角为 `title_block_bbox` 标题栏）；
   - 调用 `eda_sch_place(preview_only=true, components=[...])` 一次摸清全部器件真实尺寸、各边引脚分布与 2-pin `rotate_hint`。
2. **串行大方留白、微子块分步摆放与模块外框**：
   - 优先使用高层工具 `eda_sch_place` + `eda_sch_connect` + `eda_sch_edit`，不要用底层 `eda_mutate` 手工裸画；
   - 脚本串行施工，底线是**绝不与已有模块重叠且跨模块留白 `>= 220~280`**；当前页空间不够直接 `eda_sch_edit(action="create_page")` 新建原理图页，绝不硬塞挤成一团；
   - 按紧耦合功能拆成小块（每批 ≤ 8 颗），**摆 1 块 → 立刻 `eda_sch_connect` 连线 → 再开下一块**；模块完工后在空间允许时用 `eda_sch_place(region_box={ auto_fit: true, refs: [...本模块位号], title, description })` 加上模块外框与一句话简介；
   - 稳压/功率 IC（如 LDO、DC-DC）严格遵循 **「左输入 → 芯片居中 → 右输出」** 能量流：输入电容竖挂在左侧 `VIN` 实线母线下方、输出电容竖挂在右侧 `VOUT` 实线母线下方，绝不把输入电容架在芯片头顶让地线穿切输出线；
   - **严守「上正下负」、左右舒展、就近挂电源符与十字汇交（`+`）**：电源在上方朝上、地符号在下方朝下；单侧多脚器件（如 `DS18B20`）优先把信号上拉与电源退耦**分列左右两侧**展开、各自就近挂朝上 `VDD` 与朝下 `GND`（绝不为省一个电源/地符绕跨信号线或倒挂电源）；上下同轴元件与左右引线汇交时优先用干净的十字交点（`+`）减少多余分叉；
   - 外围阻容优先用 `align: { my_pin, to, gap }`（`gap` 取 `50~80`），串联电阻/差分对同列对齐且距 IC 留足 `>= 60~80` 水平净空以便导线标签清爽横排；大器件间距 `>= 120~180`，相邻阻容间距 `>= 40~60`。
3. **顺线符号、相邻端口平行对齐、严禁压线与跨页互联规范**：
   - 电源/地一律放 `flags` 挂标准 Power/GND 符号（天然跨页互通；绝不用 `ports` 或 `eda_mutate` 强建电源 `NetPort`）；跨块/跨页信号用方向准确的 `ports`（`IN`/`OUT`/`BI`）；
   - `flags` 与 `ports` 的方向已由 `eda_sch_connect` **自动顺着末端导线方向朝外对齐**，同侧相邻端口（如 `UART_TX`/`UART_RX`）自动对齐到同一 X/Y 保持平行整齐，且禁止压在已有直连导线中间（遇到已有导线会自动垂直 T 形引出分支），日常留空 `rotation` 和 `stub` 即可；
   - 同侧相邻同网引脚合并进 `pins: [...]` 走一条汇流母线并只挂 1 个符号。
4. **异常停机询问与闭环验收**：
   - 遇库符号引脚与 `circuit.yaml` 冲突或器件 UUID 失效，立刻调 `ask_user` 请用户拍板，禁止私自替料；
   - 完工后依次执行 `eda_render_schematic`（视觉审图）→ `eda_netlist_query(refresh: true)`（核对网表连通性）→ `eda_drc_check`（0 错误），最后调用 `submit_artifact` 提交验收记录。
