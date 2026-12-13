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

## 1. 微子块施工流（快落笔、少内耗）
- 先 `read` 目标模块的 `circuit.yaml` 与 `design.md`，再调一次 `eda_sch_place(preview_only=true)` 看清安全区、`suggested_start` 与真实符号引脚。
- 按 **2~5 颗器件的微子块** 边摆边连（`eda_sch_place` → `eda_sch_connect`），根据返回的 `canvas_occupancy` 推进下一块；局部纠结最多比 2 个方案，选更直接清爽的立即落笔。
- 局部修改批量合并进一次 `eda_sch_edit`，不要每改 1 条线就跑 `eda_netlist_query` 或 `eda_sch_audit`；查图元 ID 用一次 `eda_schematic_summary(include_coords=true, include_wires=true)`。
- 若单页确实放不下，调 `eda_sch_edit(action="create_page", page_name="...")` 新建专属子页；绝不为硬塞进窄框压缩间距。

## 2. 轻量布局审美（原理图只为易懂易读，不是 PCB 布局）
1. **留足走线走廊**：不要模仿 PCB 紧贴把电容/电阻塞死在多脚 IC 引脚旁堵死扇出走廊。
2. **清晰零交叉 > 死守朝向**：坐标系 **`+X 向右、+Y 向上`**（右下角标题栏）。总体左进右出、上电源下地；但多引脚连接器/IC 的顶脚或夹缝电源/地脚，**留空 `stub`/`bend_y`** 让服务端向最近空旷外侧 L 形零交叉逃逸（顶脚 GND 向开阔上方逃逸完全合理，绝不为“朝下”穿干线或绕大倒钩）。
3. **能共线就共线、能十字（`+`）就别错位双红点**：接在同一节点的左右器件尽量等高对齐同一水平线，与上下支线汇于同一个十字交点。
4. **舒展留短引线、不撞字**：器件与丝印/旗标不叠压；竖直挂在水平干线下的旁路/TVS/下拉件，**顶引脚比干线略低 `10~20`**（留出一小段绿色短引线，不要把引脚尖直接顶在水平干线上；优先用 `align` 自动下沉 20）。

## 3. 干净连线语义（跨区用网络端口，不用网络标号）
- 电源/地一律放 `flags`（全局跨页互通，同侧同网多脚合并进 `pins: [...]`）；删改旗标直接按返回里的 `created_flags`（含坐标和来源引脚）定位 ID。
- **跨子块及跨页普通信号一律用方向准确的 `ports`（网络端口 `IN`/`OUT`/`BI`），不要用 `NET` 网络标号**；空脚传 `no_connect` 打叉。
- 同页近距信号优先物理导线直连，已直连的局部内部节点（串阻两端、分压中点、栅极驱动等）保留自动网名更干净，不要插悬空 `NET` 标签天线。
- 日常留空 `rotation`/`stub`/`bend_y`，由 `eda_sch_connect` 内置 0.1 inch 网格引擎自动避障、T 接与夹缝逃逸。

## 4. 外框与收尾闭环
- 全部摆连完工后加模块外框：`eda_sch_place(region_box={ auto_fit: true, refs: [...], title: "<task_id>: <模块名称>", description: "<一句话摘要>" })`。
- 收尾闭环（克制渲染，原则上 1~2 次）：`eda_render_schematic` 看图确认清爽（疑点可用白底 `region` 放大）→ `eda_netlist_query(refresh=true)` 核对关键网络 → `eda_drc_check` 0 错误 → `submit_artifact(task_id=...)`。遇符号引脚与 `circuit.yaml` 冲突或 UUID 失效立即 `ask_user`，严禁私自换料。
