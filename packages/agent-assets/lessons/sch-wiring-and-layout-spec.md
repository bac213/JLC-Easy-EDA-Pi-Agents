---
lesson_id: sch-wiring-and-layout-spec
kind: guideline
title: "嘉立创 EDA 原理图微子块施工、轻量审美与连线语义规范"
stages: ["script","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["原理图","布线","摆件","eda_sch_place","eda_sch_connect","eda_sch_edit","flags","ports","NetPort","短引线","网格","外框"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 嘉立创 EDA 原理图微子块施工、轻量审美与连线语义规范

> 适用场景：脚本子会话在嘉立创 EDA 专业版摆件、连线、加外框及审计局部重布时查阅。

## 1. 微子块施工流（`Draft` 骨架 + `Draft-Judge` 实时护航）
- 先 `read` 目标模块的 `circuit.yaml` 与 `design.md`，再调一次 `eda_sch_place(preview_only=true, components=[...], draft_nets=[...])` 看清安全区、真实符号引脚与内置 **`Draft + Draft-Judge` 预审施工蓝图 `draft_plan`**（含 `micro_blocks`、G5 正立极性朝向、走廊坐标/`align_hint` 与 `wiring_guide`，且服务端已按页缓存）。
- 按 `draft_plan.micro_blocks` 逐块边摆边连（`eda_sch_place` → `eda_sch_connect`）：省略 `x/y/rotation` 可直接继承本页缓存的已校验坐标与朝向，也可手写 `x/y` 或 `align` 微调；每次 `eda_sch_connect` 末尾都会自动跑毫秒级 `Draft-Judge` 实时微裁判，若返回 `draft_judge.alerts`（如 2 脚件倒立、导线穿件、撞字），当场合并进一次 `eda_sch_edit` 修净后再开下一块。
- 局部修改批量合并进一次 `eda_sch_edit`，不要每改 1 条线就跑 `eda_netlist_query` 或 `eda_sch_audit`；查图元 ID 用一次 `eda_schematic_summary(include_coords=true, include_wires=true)`。
- 新建/空白页默认已设为 **A3（`1655×1170`）且关闭明细表**。**施工期采用「无墙无限草稿桌」**：允许先在图框右/上方宽敞空地舒展画好每个独立功能子块，绝不为硬塞进当前窄框挤压器件；全部连线完工后直接调用一次 `eda_sch_tidy(operations=["reflow_modules"])` 即可按物理连通子块自动扩图幅（A3→A2→A1）并整块平移居中排齐（网表 100% 不变）。

## 2. 轻量布局审美（原理图只为易懂易读，不是 PCB 布局）
1. **留足走线与端口走廊（多一段正交线无任何惩罚）**：不要模仿 PCB 紧贴。水平 IC 引脚外侧应先留 `30~60` 水平走廊；竖直上拉电阻优先**错开 IC 引脚 X**（如左移 40~80）挂在水平信号线上做 `T` 接；若 IC 同侧既有 `NetPort`（`stub 30` + 端口体与文字总宽约 `100~130`）又必须接水平阻容，该阻容须距 IC 引脚 **`≥ 140`**（别盲猜 `80~90`，否则必撞端口文字）。
2. **清晰零交叉 > 死守符号朝向**：坐标系 **`+X 向右、+Y 向上`**（默认 A3 且已关闭右下角明细表；若页面开启了明细表则需避让 `title_block_bbox`）。总体左进右出；**电源/地符号朝向顺应引脚自然出线即可**（水平引脚顺线横向、顶边地脚朝上、负电源/运放底脚朝下都是完全正常的工程画法）——留空 `stub`/`bend_y` 让服务端自动避让，**切勿为了强掰竖直朝向而拆散器件、绕大弯或反复删线重连**。
3. **同子块连续供电/滤波干线 + 能共线就共线**：
   - 同子块连续功率/滤波路径（输入 → 磁珠/电感 → 滤波电容排 → 测试点/芯片电源脚）**优先一根连续水平干线穿到底，仅在外端挂 1 个电源符号**，不要把每颗电容/电感/测试点拆成满屏孤立电源符；串联中间节点（如 `FB1.2 ↔ L2.1`）用 `wires` 直连，勿插电源符。
   - **已连线的引脚可直接补挂 `flags`**（服务端会自动安全 T 接），无需为了挂旗标拆搬器件或另起孤岛；多子单元器件（如双运放 `U8.1`/`U8.2`）可用 `U8.1:4`、`U8.2:4` 精准寻址，传 `flags` 挂同名电源脚时服务端会为各子单元分别就近独立挂符号。
   - 接在同一节点的左右器件尽量等高对齐同一水平干线，竖直旁路/下拉件优先留出 `10~20` 可见绿线引出段汇入干净的十字（`+`）或 `T` 交点（若与水平脚平齐，服务端也会安全直连不再强绕小耳朵）。
4. **舒展留短引线、网络标签清晰不压件、保留库规范短值**：
   - 器件与丝印/旗标/网络标签不叠压；修改手绘坐标干线时终点截齐到最外侧接入点，切勿留下悬空线尾盲端。
   - **网络标签与端口可读性**：在导线上挂网络标签（`wire.net` / `wire_updates`）时，必须保证所在水平线段足够长（≥ 标签文字宽度 + 20 留白）且远离连接器/IC 本体，避免标签文字压盖器件本体或引脚编号；同时避免竖直电源/信号线穿过水平 `NetPort` 文字区（视觉看图发现压盖或穿字应立即拉长间距或微调器件位置）。
   - 已绑定立创 LCSC 库器件落位时**省略 `value` 覆写**（服务端也会自动保留库自带的规范短值如 `100nF`/`5.1kΩ`），切勿强行写入 `"100nF 50V X7R"` 这类超长规格串，避免叠字与 `ATTRMATCHCODE` 警告。

## 3. 干净连线语义（跨区用网络端口，不用网络标号）
- 电源/地一律放 `flags`（全局跨页互通，同侧同网多脚合并进 `pins: [...]`）；删改旗标直接按返回里的 `created_flags`（含坐标和来源引脚）定位 ID。
- **跨子块及跨页普通信号一律用方向准确的 `ports`（网络端口 `IN`/`OUT`/`BI`），不要用 `NET` 网络标号**；特别是**大 MCU（≥16 脚）与独立外设子块（TF 卡、OLED、按键阵列等）即使在同页也应遵循 `wiring_guide.net_ports` 用 `ports` 解耦**（ESD 紧跟其保护的连接器/按键组成独立子块），严禁拉满屏跨越多个子块的绿色蜘蛛网；空脚传 `no_connect` 打叉。
- 同页近距信号优先物理导线直连，已直连的局部内部节点（串阻两端、分压中点、栅极驱动等）保留自动网名更干净，不要插悬空 `NET` 标签天线。
- 日常留空 `style`/`rotation`/`stub`/`bend_y`，同页连线**直接传器件引脚 `from: "U1.46", to: "C6.1"`** 由 `eda_sch_connect` 内置 0.1 inch 网格引擎自动顺向引出、避障、T 接与夹缝逃逸，避免手拆偏栅格 `"x,y"` 坐标段（手绘坐标总线修改后注意截齐到最外侧接入点，别留悬空线尾）。

## 4. 外框、中文备注与收尾闭环
- 全部摆连完工后加模块外框与说明备注：`eda_sch_place(region_box={ auto_fit: true, refs: [...], title: "<task_id>: <中文模块名称>", description: "<一句话中文摘要>" }, notes=[...])`；**原理图文字备注（`notes`）及外框 `title`/`description` 一律用简洁中文书写**（芯片型号、位号、网络名、封装、单位如 `3.3V` / `100mil` / `TTL` 保留专业英文缩写，不写整段英文备注）。如需调整文本位置，直接调用 `eda_sch_edit(action="modify", text_updates=[...])` 原地移动即可。
- 收尾闭环（克制渲染，原则上 1~2 次）：`eda_render_schematic` 看图确认清爽（重点核对无悬空线尾、无导线穿件、无网络标签压盖器件/导线穿字，疑点可用白底 `region` 放大）→ `eda_netlist_query(refresh=true)` 核对关键网络 → `eda_drc_check` 0 错误 → `submit_artifact(task_id=...)`。遇符号引脚与 `circuit.yaml` 冲突或 UUID 失效立即 `ask_user`，严禁私自换料。
