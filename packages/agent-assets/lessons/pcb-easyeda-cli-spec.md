---
lesson_id: pcb-easyeda-cli-spec
kind: guideline
title: "嘉立创 EasyEDA Pro CLI 接口规范、运行时契约与避坑手册（pcb_floorplan / pcb_review）"
stages: ["pcb", "pcb_floorplan", "pcb_review"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["PCB","CLI","easyeda-cli","cli_doc","cli_script","API","mil","getState","安装孔","禁布区","叠层","规则","PCB脚本工具库","eda_pcb_tool_run"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 嘉立创 EasyEDA Pro CLI 接口规范、运行时契约与避坑手册

> 适用角色：`pcb_floorplan` 与 `pcb_review`（均拥有**全量开放 EasyEDA CLI** 查文档 + 即写即跑 `cli_script` + PCB 脚本工具库 RAG JS 脚本读写与快速微调能力）。

## 1. 三步决策流：先搜 PCB 脚本工具库 → 再渐进查文档 → 即写即跑（无需先保存）

1. **优先 1 步复用 PCB 脚本工具库打包脚本**（免手写样板 JS）：
   - 先用 `eda_pcb_tool_search`（L1）检索，命中后直接 `eda_pcb_tool_run(mode="tool", tool_id="cli.<name>")`。
   - 内置 8 个开箱即用 CLI 脚本：
     - 自主切屏/建板 + CLI 教学范例：`cli.open_or_switch_pcb`（支持 `eda_pcb_tool_spec(tool_id="cli.open_or_switch_pcb", include_source=true)` 查看标准 CLI 源码写法）
     - 同步网表：`cli.import_changes`（自动反查原理图 UUID、建板/切屏并同步至 PCB）
     - 6 个高频查询：`cli.board_info`（板名/层数/对象计数）、`cli.board_outline_read`（精确板框/安装孔/挖槽，无板框安全返回 `has_outline: false`）、`cli.layers_stackup_read`（启用铜层与叠层列表）、`cli.design_rules_summary`（当前 DRC 规则概况）、`cli.components_summary_read`（器件位号/层/坐标/旋转/锁定与 DNP 统计）、`cli.drc_ratlines_read`（飞线数与在线 DRC 概况）。
2. **PCB 脚本工具库未命中时，严格按三步渐进查本机权威文档（严禁凭记忆猜签名、严禁空参全库 dump）**：
   - 第 1 步关键词检索：`eda_pcb_tool_run(mode="cli_doc", doc_target="api", doc_search="<english_keyword>")`（至少 2 字符；查文件结构时传 `doc_target="format"`）
   - 第 2 步查类方法列表：`eda_pcb_tool_run(mode="cli_doc", doc_class="<ClassName>")`（如 `PCB_Layer`、`PCB_PrimitiveHole`、`PCB_Drc`、`DMT_Board`）
   - 第 3 步查单个方法完整签名：`eda_pcb_tool_run(mode="cli_doc", doc_class="<ClassName>", doc_method="<methodName>")`
3. **核实签名后直接即写即跑，无需先 `eda_pcb_tool_save`**：
   - 临时或一次性任务：直接调 `eda_pcb_tool_run(mode="cli_script", script="...", params={...}, read_only=true|false)` 立即在实机执行。
   - 仅当某个多步脚本已验证跑通且后续新板会反复复用时，再事后调 `eda_pcb_tool_save(kind="cli_script", tool_id="cli.<name>", ...)` 沉淀入 PCB 脚本工具库，下次 1 步搜出复用。

## 2. `mode="cli_script"` 运行时契约（避免首轮撞报错）

- **函数体签名**：你的 `script` 会被包裹在 `async (eda, args) => { <script> }` 中执行：
  - 顶层直接写 `await` 语句，**必须显式 `return <JSON可序列化结果>`**；
  - 调用 `eda_pcb_tool_run` 时传入的 `params` 对象在脚本内对应变量 **`args`**（不是 `params`）；
  - 顶层返回 `ok: true` 仅说明 JS 未抛异常，务必检查内层 `result.value` 确认业务执行结果。
- **只读标志与自动事务**：
  - 纯查询脚本**务必传 `read_only: true`**（跳过命令组事务，运行时仅允许 `get*/find*/list*/is*/has*/check*/query*/read*/zoom*/calculate*/getState_*` 类方法）。
  - 写操作（`read_only: false`）由服务端自动加 Canvas 互斥锁并自动包 `beginCommandGroup / commitCommandGroup / rollbackCommandGroup`；**脚本内严禁手动调用任何 CommandGroup 方法**。
- **静态审计与运行时安全底线（仅护宿主机与工程安全，不阉割任何 EasyEDA API）**：
  - 禁止 `require`、`import()`、`process`、`child_process`、`eval`、`Function`、`globalThis/window/global/self`、`Proxy`、`Reflect`、`constructor/__proto__/prototype`；
  - 禁止动态下标访问 `eda[key]`（必须显式点属性调用，如 `eda.pcb_Layer.getAllLayers()`）；
  - 禁止 `sys_FileSystem` 写/删本地文件、禁止 `dmt_Project/dmt_Board` 删除整个工程或板文档。

## 3. EasyEDA Pro API 核心惯例与高频避坑

1. **命名空间大小写映射铁律（最常见踩坑）**：
   - 查文档 `doc_class` 前缀为**全大写**：`PCB_Layer`、`PCB_Drc`、`PCB_Document`、`PCB_PrimitiveHole`、`PCB_PrimitiveRegion`、`PCB_PrimitivePolyline`、`PCB_PrimitiveAttribute`、`PCB_PrimitiveComponent`、`PCB_MathPolygon`、`DMT_Board`、`DMT_Pcb`、`DMT_SelectControl`；
   - 写脚本调用 `eda.*` 时前缀为**全小写**：`eda.pcb_Layer`、`eda.pcb_Drc`、`eda.pcb_Document`、`eda.pcb_PrimitiveHole`、`eda.pcb_PrimitiveRegion`、`eda.pcb_PrimitivePolyline`、`eda.pcb_PrimitiveAttribute`、`eda.pcb_PrimitiveComponent`、`eda.pcb_MathPolygon`、`eda.dmt_Board`、`eda.dmt_Pcb`、`eda.dmt_SelectControl`。
2. **单位与坐标系铁律**：
   - EasyEDA Pro PCB API 的坐标、孔径、线宽默认单位为 **`mil`**（不是 `mm`！）：
     - `const MM_TO_MIL = 1 / 0.0254;`（约 `39.3700787`），`const mmToMil = (v) => v / 0.0254;`、`const milToMm = (v) => v * 0.0254;`
   - 本系统 `eda_pcb_set_board_outline` 默认以 `(0, 0)` 为左上角向 **`-Y`** 方向延伸（板内 Y 通常为负值）；在写安装孔/禁布区/挖槽前，先调 `cli.board_outline_read` 确认实板 `board_mm` 的真实 `[minX, maxX] × [minY, maxY]` 坐标区间，避免画到板外。
3. **图元对象取值必须用 `getState_*()`**：
   - `getAll()` / `get()` 返回的是图元代理实例，直接读 `obj.x` / `obj.designator` 通常为 `undefined`；统一用 `obj.getState_PrimitiveId()`、`obj.getState_X()`、`obj.getState_Y()`、`obj.getState_Rotation()`、`obj.getState_Layer()`、`obj.getState_Designator()`、`obj.getState_PrimitiveLock()`、`obj.getState_AddIntoBom()`（具体 getter 列表可用 `cli_doc` 查对应 `PCB_Primitive*` 类）。
4. **多边形构造**：
   - 禁布区/挖槽/区域轮廓接口若接收多边形对象，通过 `eda.pcb_MathPolygon.createPolygon(sourceArray)` 构造（具体参数顺序先用 `cli_doc(doc_class="PCB_MathPolygon")` 核对）。
5. **文档激活态与不稳定接口规避**：
   - 调用 `pcb_Primitive*` 前确认当前激活文档为 PCB（`const info = await eda.dmt_SelectControl.getCurrentDocumentInfo();`，`documentType === 3` 表示 PCB）；
   - **`PCB_Source*` / `DMT_SourcePcb` 仍为 alpha 不稳定接口**，PCB 侧一律使用稳定的 `PCB_Primitive*` / `PCB_Document` / `PCB_Layer` / `PCB_Drc` / `DMT_*`。

## 4. 全量开放的 EasyEDA CLI 能力与安全底线

- **全量开放（`pcb_floorplan` 与 `pcb_review` 均可用）**：
  - 全部文档与视口控制：`dmt_SelectControl`、`dmt_EditorControl`（打开/切换/激活文档）、`dmt_Board`、`dmt_Pcb`；
  - 全部板级配置：叠层 (`pcb_Layer`)、DRC 规则 (`pcb_Drc`)、机械安装孔 (`pcb_PrimitiveHole`)、挖槽/禁布区 (`pcb_PrimitiveRegion`)、板框与属性文字；
  - 全部实板图元快速微调与原生能力：`pcb_PrimitiveComponent`（器件快调）、`pcb_PrimitiveLine / Track / Arc / Via / Pour / Fill / String`（导线/过孔/铺铜/丝印快调）、`pcb_Document.startAutoRouting` 等，均可通过即写即跑 `mode="cli_script"` 或沉淀到 PCB 脚本工具库 RAG 的 JS 脚本快速执行；
- **唯一安全底线（静态 + 运行时双拦截）**：
  - 禁止 JS 沙箱逃逸（`eval`/`Function`/`process`/`require`/`window`/`Proxy`）、禁止 `sys_FileSystem` 写/删本地文件、禁止 `dmt_Project/dmt_Board` 删工程/删板、禁止手调 `begin/commit/rollbackCommandGroup`（由外层自动托管事务）；
  - 工程纪律：绝不通过 CLI 修改人工锁定件（`PrimitiveLock` / `locked_refs`）。

## 5. 即用脚本范例

```js
// 例 1：纯只读查指定前缀器件的真实 mm 坐标与锁定态（read_only: true, params: { prefix: "J" }）
const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
const prefix = String(args.prefix || "").toUpperCase();
const milToMm = (v) => Math.round(v * 0.0254 * 100) / 100;
const hits = [];
for (const c of comps) {
  const ref = String(c.getState_Designator ? c.getState_Designator() : "");
  if (prefix && !ref.toUpperCase().startsWith(prefix)) continue;
  hits.push({
    ref,
    xMm: milToMm(c.getState_X()),
    yMm: milToMm(c.getState_Y()),
    rot: c.getState_Rotation(),
    layer: c.getState_Layer(),
    locked: Boolean(c.getState_PrimitiveLock && c.getState_PrimitiveLock()),
  });
}
return { count: hits.length, hits };
```

```js
// 例 2：先用 cli_doc(doc_class="PCB_PrimitiveHole", doc_method="create") 核实签名，
// 再按 cli.board_outline_read 的真实 mm 区间批量落四角安装孔（read_only: false）
const mmToMil = (v) => v / 0.0254;
const diamMil = mmToMil(Number(args.hole_diam_mm || 3.2));
const created = [];
for (const pt of args.points_mm || []) {
  // 具体参数位置以本机 cli_doc 返回的 PCB_PrimitiveHole.create 签名为准
  const h = await eda.pcb_PrimitiveHole.create(mmToMil(pt.x), mmToMil(pt.y), diamMil);
  created.push(h && h.getState_PrimitiveId ? h.getState_PrimitiveId() : null);
}
return { createdCount: created.length, ids: created };
```
