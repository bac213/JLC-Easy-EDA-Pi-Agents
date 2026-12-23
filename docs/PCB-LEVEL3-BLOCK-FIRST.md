# PCB Level 3 精简主路径架构：Block-First 异形拼块 × 库 5 可执行工具 RAG × 统一 PcbPatch

> **状态**：正式定稿主路径架构，取代早期过度膨胀的三层脚本草稿与反向自顶向下红框流程。  
> **核心目标**：先跑通**人机交互最简单、Agent 运行最复杂**的 **Level 3** 全链路——开局确认一次板框与拼板，之后由 Agent 自主闭环完成布局、布线、铺铜、丝印与嘉立创官方详细 DRC 验真。

---

## 1. 核心范式翻转：Block-First（先局部异形成块，再宏观搭积木，后跨块拉线）

```text
P0 · 自动转板与基线
  importChanges(force=true) 自动原理图转 PCB（零人工点按钮） + 读取 pcb-brief.yaml 意图契约
      │
      ▼
Stage 1 · 局部成块（Local Block Synthesis · 脱离板框 · 纯局部坐标系 (0,0)）
  每个功能模块由「库 5 工具 / Micro+Micro-Judge / 隔离沙盒脚本」独立排成紧致异形拼块 ModuleBlock
  产出：真实子矩形并集 collisionRects[]（非矩形外框！）、真实外轮廓 outlinePolygon[]、
        真实凹凸边界上的出线口 ports[]、内部相对位姿 partsRel[]、可选块内预走线 localCopper[]、1~3 个形态变体
      │  （零板框越界、零他区干扰、零画布锁、零 epoch 冲突）
      ▼
Stage 2 · 宏观搭积木（Non-Rectangular Macro Tetris Packer）
  汇总所有拼块真实面积与跨度 → 推荐/绘制板框（或采用用户异形板框）
  Macro + 异形子矩形碰撞/MTV 求解器按「真实异形咬合 + 出线口对准 + 最小飞线交叉 + 连接器贴边 + 绕开安装孔/挖槽」
  对拼块做「平移 × 0/90/180/270° 旋转 × 变体择优」（不合适可毫秒级单块重塑）
  → 用户确认 1 次真实异形拼板图（或自动模式直过）→ 统一 PcbPatch 一次性原子落盘并留撤销快照
      │
      ▼
Stage 3 · 跨块通道布线 + 铺铜 + 丝印 + 官方详细 DRC 自修闭环
  按优先级用库 5 内置 Rust 引擎（ROUTE3D / BUS_PLAN / TUNE_SINGLE / TUNE_DIFF / TUNE_BUS）与沙盒脚本
  沿块间走线走廊拉通信号与电源（官方 startAutoRouting 仅作参考，不作核心依赖）
  → getRatlines 核验 0 飞线 → add_pour + rebuildAllCopperRegions 铺铜 → 丝印整理
  → pcb_Drc.checkDetailed 详细分组验真 → 局部解冻微调（同报错指纹连续 3 次无改善熔断问人）
  → 2D/3D 真板截图验收 & Gerber/BOM/CPL 导出
```

---

## 2. 几何铁律：异形拼块精确咬合（严禁外接矩形碰撞避让）

真实 PCB 功能块（电源 L 形、USB+ESD T 形、MCU 缺角形）极少是实心矩形。为避免外接矩形（AABB）浪费 30%–50% 板面并支持包绕安装孔/异形板框，每个 `ModuleBlock` 必须满足：

- **碰撞体**：`collisionRects[]`（块内每个实装器件含装配留空的精确矩形 + 可选块内走线保护走廊）；
- **初筛 + 精检**：两块外包络 AABB 仅作 O(1) 初筛；凡 AABB 相交，必须逐对计算 `A.collisionRects[i]` vs `B.collisionRects[j]` 的精确间隙（满足 `interBlockGapMm`）与刚体最小分离向量（MTV）；
- **板框/挖槽校验**：逐个子矩形做 `boxInsideBoardPolygonNm(..., boardPolygon, boardHoles, EDGE)`，允许 L/T 形块自然包绕安装孔与凹角；
- **真实出线口**：`ports[]` 落在真实凹凸轮廓边上，刚体旋转 `0/90/180/270°` 时同步旋转所有 `collisionRects`、`ports`、`partsRel` 与 `localCopper`。

---

## 3. 统一 `PcbPatch` 原子落盘与 v4.1 桌面端原生原语

所有修改（来自 `Macro` 拼板展开、Rust 求解器、库 5 脚本、局部微调）统一产出标准 **`PcbPatch`** 并经同一道窄门原子落盘：
- **支持图元**：`moveParts`（含 `rotation` / Top↔Bottom 翻面）、`addTracks`、`deleteTrackIds`、`addVias`、`deleteViaIds`、`addPours`、`addFills`、`rebuildCopper`、`moveDesignators`。
- **三条硬安全阀**：
  1. **人工锁不可碰**：`PrimitiveLock === true` 或 `pcb-constraints.yaml` 里的 `locked_refs` 严禁触碰；
  2. **原子事务 + 必回读**：通过 `pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup` 写入并强校验回读，失败整组回滚；
  3. **撤销快照栈**：每次提交自动记录前态逆向补丁，支持一键回退至任意检查点；并配**问题指纹 3 次熔断器**，同类错误连续 3 次未收敛立即停手问人。
- **吸收的 v4.1 桌面端原生原语**（参考官方 `eext-run-api-gateway` 实测签名，全部走桌面端 `lceda-pro CLI`）：
  - `importChanges(schUuid, true)` 自动原理图转 PCB + 回读防伪成功；
  - `pcb_Drc.checkDetailed({ includeGroups: true })` 分组详细官方 DRC；
  - `startCalculatingRatline` + `getRatlines` 精准剩余飞线清单；
  - `pcb_PrimitivePour.create` + `rebuildAllCopperRegions` 动态铺铜重铺；
  - `pcb_PrimitiveAttribute.modify` 位号丝印位置/旋转调整；
  - `getCurrentRenderedAreaImage` / `openPcb3DPreview` / `zoomToRegion` 真板 2D/3D 截图；
  - `pcb_ManufactureData.getGerberFile / getBomFile / getPickAndPlaceFile / get3DFile / getPdfFile` 制板导出。

---

## 4. 库 5：可执行工具 RAG（极简 2 态 × 3 层渐进加载 × 隔离沙盒）

**设计方针**：收敛常驻工具面，扩大库 5 按需召回能力。

- **极简 2 态生命周期**（砍掉 7 级官僚审批和 T2 YAML DSL）：
  - `ephemeral`：当前会话在沙盒临时试跑的 JS 脚本；
  - `verified`：经结构校验 + 边界自测通过后持久化入 SQLite（`tool-library.db`，FTS5 + 标签/类别 + 语义检索），附 `disabled` 开关。
- **3 层渐进加载（零上下文污染）**：
  - **L1 索引**（`eda_pcb_tool_search`）：仅返回 `id / kind / category / summary / tags / source`；
  - **L2 契约**（`eda_pcb_tool_spec`）：命中后才加载参数 Schema、前置条件与调用示例；
  - **L3 运行时**（`eda_pcb_tool_run`）：直接运行内置引擎或隔离 Worker 沙盒脚本（1.5s 硬杀超时、操作数上限、零 FS/网络/进程逃逸），只返回验证后的 `ModuleBlock`、`PcbPatch` 或分析报告——常规调用 LLM 无需阅读源码。
- **首批内置库 5 工具（全量唤醒现役资产）**：
  - 成块类（`kind: "block"`）：`block.ic_star_micro`（`Micro + Micro-Judge + RELAXED`）、`block.passive_array`、`block.power_loop`、`block.edge_connector_bank`、`block.circular_array`；
  - 布线/修整类（`kind: "patch"`）：`route.rust_3d`、`route.bus_plan`、`route.tune_single`、`route.tune_diff_pair`、`route.tune_bus`、`pour.gnd_plane`、`silk.auto_designators`；
  - 诊断类（`kind: "analyze"`）：`analyze.diagnose_bus`、`analyze.micro_judge`。

---

## 5. 收敛后的 PCB 主脑常驻工具面

面向 Level 3 主脑，核心常驻能力收敛为极简正交集（专用求解器全部迁入库 5 按需检索）：
1. `eda_pcb_block_build` — Stage 1 局部异形成块 / 单块重塑（调用库 5 成块工具、Micro 或沙盒脚本）
2. `eda_pcb_block_pack` — Stage 2 宏观异形搭积木（真实子矩形咬合 + 旋转/变体寻优 + 真轮廓 ASCII 预览 + 可选一键落盘）
3. `eda_pcb_patch` — 统一 `PcbPatch` 干跑校验 / 原子落盘 / 撤销回滚 + v4.1 原生操作（转板、详细 DRC、剩余飞线、截图、制板导出）
4. `eda_pcb_tool_search` — 库 5 L1 按需检索
5. `eda_pcb_tool_spec` — 库 5 L2 参数契约加载
6. `eda_pcb_tool_run` — 库 5 L3 内置工具 / 隔离沙盒脚本执行（产出 `ModuleBlock` / `PcbPatch` / 分析）
7. `eda_pcb_tool_save` — 库 5 脚本验证沉淀

> 配合既有的 `eda_pcb_overview`、`eda_pcb_set_board_outline`、`eda_pcb_constraints` 及只读原理图工具，构成干净、低摩擦的 Block-First Level 3 主路径；后续按实板缺口持续往库 5 增量补工具，而不再膨胀常驻工具表。
