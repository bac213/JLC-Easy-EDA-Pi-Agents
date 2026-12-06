---
name: easyeda-schematic-draw
description: 脚本子会话专属指南：快落笔、微子块迭代、夹缝自动避让、通过 eda_sch_place / eda_sch_connect / eda_sch_edit 施工与闭环自检。
---

# 嘉立创 EDA 原理图施工规范

1. **快落笔、禁止雷霆大思考（最核心铁律）**：
   - 先读 `.eda-agent/modules/<task_id>/circuit.yaml`、`design.md`，再调用一次 `eda_sch_place(preview_only=true, components=[...])` 获取安全区、推荐起步坐标 `suggested_start` 及符号引脚分布；
   - **严禁一次性脑算全模块坐标**：本轮只规划第 1 个微子块（2~5 颗器件），从 `suggested_start` 直接落笔并连线，连完再按返回的 `canvas_occupancy` 开下一块；
   - **2 方案止损律**：任何局部布局/绕线纠结最多比较 2 个方案，禁止超过 3 步坐标推演；落笔后可看图微调，整页版面更有 `audit` 终审重排；
   - **夹缝引脚“一秒逃逸”**：同侧相邻引脚中间夹 `GND`/`VCC` 或被隔开的电源使能脚（如 LDO 左侧 `VIN/VSS/CE`、ESD 中间脚），直接对被隔开的电源脚单独挂同名 `flags` 即可——服务端 `eda_sch_connect` 会自动对夹缝水平引脚执行向上(`VCC`)/向下(`GND`)的 L 形避让，**严禁为省一个符号去绕线或旋转/镜像主干芯片**。
2. **串行大方留白与默认布局定式**：
   - 优先使用 `eda_sch_place` + `eda_sch_connect` + `eda_sch_edit`（`modify` 已原生支持移动/旋转/改名 `netflag`/`netport` 与 `wire_updates` 改导线网络标签；首张空白默认页可用 `rename_page` 直接复用），不要用 `eda_mutate` 裸画，也不要反复调底层 `eda_query` 翻图元（查图元 ID 直接调一次 `eda_schematic_summary(target_page=..., include_coords=true, include_wires=true)`）；
   - 批量合并提交改动与连线，**禁止每改 1 条线/1 颗器件就调一次 `eda_netlist_query` 或 `eda_sch_audit`**；
   - 忽略 `plan.yaml` 里可能偏窄的 `canvas_region` 宽高，底线是**绝不重叠且跨模块留白 `>= 220~280`**；页满直接 `eda_sch_edit(action="create_page")` 新建页；
   - **上正下负 & 左进右出**：电源在上方朝上、地符号在下方朝下；稳压/功率 IC 输入电容竖挂在左侧 `VIN` 母线下方、输出电容竖挂在右侧 `VOUT` 母线下方，并联电容用 `align` 等高一字竖排；上拉电阻**竖放节点正上方**挂朝上 `VDD`/`VBAT`（绝不横塞进隔壁电容地线间绕麻花）；单侧多脚器件（如 `DS18B20`）信号与电源分列左右；同节点上下多元件与左右引线对齐形成十字交点（`+`）；
   - 外围阻容优先用 `align: { my_pin, to, gap: 50~80 }` 省去坐标计算；大器件间距 `>= 120~180`，相邻阻容 `>= 40~60`，串阻距 IC `>= 60~80`；完工后加 `region_box(auto_fit: true, refs, title, description)`。
3. **克制网络标签 & 顺线符号与服务端自动避让**：
   - 电源/地一律放 `flags` 挂标准 Power/GND 符号（绝不用 `ports` 或 `eda_mutate`）；
   - **极度克制使用网络标签**：同页近距信号**优先物理导线直连**，**严禁插悬空短线天线挂 `NET` 标签替代同页连线**（更禁止短线穿隔壁地线）；已直连的局部内部节点（栅极驱动、分压中点、RC 节点）无需强贴网名，仅在同页少量确需标识的近距关键点克制使用；跨块/跨页信号一律用方向准确的 `ports`（`IN`/`OUT`/`BI`）；同侧同网多引脚合并进 `pins: [...]`；
   - 引脚顺向出线 `>= 10` 格（禁止尖端 90° 贴脸折角）、避让已放旗标、防 U 型自环、旗标/端口方向对齐、同侧端口平行对齐、直连导线 T 形避让、夹缝水平引脚自动 L 形避让均由 `eda_sch_connect` 自动完成，**日常留空 `rotation`、`stub` 与 `bend_y`**。
4. **异常停机与闭环验收**：
   - 遇库符号引脚与 `circuit.yaml` 冲突或 UUID 失效，立刻调 `ask_user` 请用户拍板，禁止私自替料；
   - 完工后依次执行 `eda_render_schematic`（每模块控制在 1~2 次，避免反复截大图拖慢上下文）→ `eda_netlist_query(refresh: true)` → `eda_drc_check`（0 错误），最后调用 `submit_artifact`（必填 `task_id`）提交验收记录。
