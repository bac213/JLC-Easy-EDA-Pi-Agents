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
- 新建/空白页默认已设为 **A3（`1655×1170`）且关闭明细表**；若当前页仍是 A4/带明细表或大器件空间偏紧，优先调用 `eda_sch_edit(action="update_page", page_properties={ page_size: "A3"|"A2", show_title_block: false })` 放大本页图幅并关明细表，绝不为硬塞进窄框压缩间距，也勿随意建计划外分页。

## 2. 轻量布局审美（原理图只为易懂易读，不是 PCB 布局）
1. **留足走线与端口走廊（多一段正交线无任何惩罚）**：不要模仿 PCB 紧贴，也**严禁为了“少一段线”把引脚尖端精准对齐直穿**。水平 IC 引脚外侧应先留 `30~60` 水平走廊；竖直上拉电阻必须**错开 IC 引脚 X**（如左移 40~80）挂在水平信号线上做 `T` 接，严禁直接堆在 IC 引脚同 X 正上方；水平阻容汇入竖直分支件（如分裂终端 `R309`/`R310` + `C304`）时，竖直件必须沿水平引脚向外错开 `20~30` 再汇入节点（严禁对齐水平电阻裸脚尖同 X 拉竖线劈穿丝印）；退耦电容优先竖放（上电源下地）并错开 IC 信号端口走廊；若 IC 同侧既有 `NetPort`（`stub 30` + 端口体与文字总宽约 `100~130`）又必须接水平阻容，该阻容须距 IC 引脚 **`≥ 140`**（别盲猜 `80~90`，否则必撞端口文字）。
2. **清晰零交叉 > 死守朝向（允许朝上 `180°` GND）**：坐标系 **`+X 向右、+Y 向上`**（默认 A3 且已关闭右下角明细表；若页面开启了明细表则需避让 `title_block_bbox`）。总体左进右出、上电源下地；电源符号应保持朝上正立（勿朝下倒置）；地符号常规朝下，但多引脚连接器/IC 的顶部边缘地脚（如 `U302.8`/`J402.1`）或干线上方竖放对地 TVS（如 `D305`）**允许直接朝上 `180°` GND**——留空 `stub`/`bend_y` 让服务端自动避让即可，**切勿为了回避朝上 GND 而把竖放器件掰横、绕大弯或裸脚尖直折穿字**。
3. **能共线就共线、能十字（`+`）就别错位双红点**：接在同一节点的左右器件尽量等高对齐同一水平干线，竖直上拉/旁路件留出 `10~20` 可见绿线引出段，上下对准汇入同一个干净的十字（`+`）或 `T` 交点。
4. **舒展留短引线、网络标签清晰不压件、保留库规范短值**：
   - 器件与丝印/旗标/网络标签不叠压；竖直挂在水平干线**下方**的旁路/TVS/下拉件，**顶引脚比干线低 `10~20`**；竖直挂在水平干线**上方**的上拉电阻，**底引脚比干线高 `10~20`**——严禁将竖直脚尖与水平干线/水平引脚同高平齐（`dy=0`，零绿线脚尖直角弯是坏画法；优先用 `align` 自动正交退让 20）。
   - **网络标签与端口可读性**：在导线上挂网络标签（`wire.net` / `wire_updates`）时，必须保证所在水平线段足够长（≥ 标签文字宽度 + 20 留白）且远离连接器/IC 本体，避免标签文字压盖器件本体或引脚编号；同时避免竖直电源/信号线穿过水平 `NetPort` 文字区（视觉看图发现压盖或穿字应立即拉长间距或微调器件位置）。
   - 已绑定立创 LCSC 库器件落位时**省略 `value` 覆写**（服务端也会自动保留库自带的规范短值如 `100nF`/`5.1kΩ`），切勿强行写入 `"100nF 50V X7R"` 这类超长规格串，避免叠字与 `ATTRMATCHCODE` 警告。

## 3. 干净连线语义（跨区用网络端口，不用网络标号）
- 电源/地一律放 `flags`（全局跨页互通，同侧同网多脚合并进 `pins: [...]`）；删改旗标直接按返回里的 `created_flags`（含坐标和来源引脚）定位 ID。
- **跨子块及跨页普通信号一律用方向准确的 `ports`（网络端口 `IN`/`OUT`/`BI`），不要用 `NET` 网络标号**；空脚传 `no_connect` 打叉。
- 同页近距信号优先物理导线直连，已直连的局部内部节点（串阻两端、分压中点、栅极驱动等）保留自动网名更干净，不要插悬空 `NET` 标签天线。
- 日常留空 `style`/`rotation`/`stub`/`bend_y`，同页连线**直接传器件引脚 `from: "U1.46", to: "C6.1"`** 由 `eda_sch_connect` 内置 0.1 inch 网格引擎自动顺向引出、避障、T 接与夹缝逃逸，避免手拆偏栅格 `"x,y"` 坐标段，也不要滥用 `style: "direct"` 从裸引脚尖端 90° 贴身折弯（服务端会自动拦回正交顺向路由）。

## 4. 外框、中文备注与收尾闭环
- 全部摆连完工后加模块外框与说明备注：`eda_sch_place(region_box={ auto_fit: true, refs: [...], title: "<task_id>: <中文模块名称>", description: "<一句话中文摘要>" }, notes=[...])`；**原理图文字备注（`notes`）及外框 `title`/`description` 一律用简洁中文书写**（芯片型号、位号、网络名、封装、单位如 `3.3V` / `100mil` / `TTL` 保留专业英文缩写，不写整段英文备注）。如需调整文本位置，直接调用 `eda_sch_edit(action="modify", text_updates=[...])` 原地移动即可。
- 收尾闭环（克制渲染，原则上 1~2 次）：`eda_render_schematic` 看图确认清爽（重点核对无倒立朝下电源符、无裸脚尖零引出穿字、无网络标签压盖器件/导线穿字，疑点可用白底 `region` 放大）→ `eda_netlist_query(refresh=true)` 核对关键网络 → `eda_drc_check` 0 错误 → `submit_artifact(task_id=...)`。遇符号引脚与 `circuit.yaml` 冲突或 UUID 失效立即 `ask_user`，严禁私自换料。
