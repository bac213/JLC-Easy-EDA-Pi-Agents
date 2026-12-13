# 硬件选型参数库、选型雷达与三域知识库 — 统一实施计划

> 状态：方案已定稿并进入分阶段实施（v2 统一版）
> 定位：以「激活 LLM 注意力 + 结构化确定性筛选 + 精读手册终审」为第一性原理，统一单颗器件参数库、物料系列向量库、子电路模组 RAG 库与经验 Skill RAG 库。

## 一、总体架构：4 个逻辑库 × 3 个物理 SQLite + 1 个 Skill 目录

| 物理载体 | 承载逻辑库 | 职责与特性 |
|---|---|---|
| **`lcsc-catalog.db`**（公开参数库） | **库 1：单颗器件参数库**<br>**库 2 元信息：系列/族表** | 公开官方立创参数底座，可安全重采/分发，绝不掺杂用户私有资产 |
| **`parts-memory.db`**（私有知识库，复用现主库） | **库 1 私有层**（`parts_memory` + `lcsc_datasheet_facts`）<br>**库 3：模组 RAG 库**（`subcircuit_modules`）<br>**库 4 统计/FTS 索引** | 永久沉淀资产，与公开库按 `lcsc_id` 联查（`LEFT JOIN` 叠加 `verified / blacklisted / pins / notes`） |
| **`parts-vectors.db`**（统一向量缓存，复用现向量库） | **库 2**（`part_series`）+ **库 3**（`module`）+ **库 4**（`lesson`） | **纯派生缓存**，按 `entity_type` 隔离；换 Embedding 模型随时一键重建 |
| **`lessons/*.md`**（经验 Skill 源文件目录） | **库 4：经验 Skill RAG 库** | 极简 YAML Frontmatter + 人话 Markdown，Agent 自动草拟维护，人类可读可改，绝不要求工程师手维护 SQL |

### 核心第一性原理（4 条铁律）

1. **选型雷达 ≠ 严苛等价类**：LLM 本身权重里已有大量芯片知识，只是受限于立创关键词搜索的隧道视野（搜 `74CBTLV3257D` 只回 `3257`，搜 `RT9013-33GB` 只回 `RT9013`）。系统只需在返回精确命中的同时，附上 **5–8 条分槽选型雷达 + 相对锚点的关键参数差异**，激活 LLM 注意力；最终拍板与引脚核验永远交给 PDF 手册。
2. **品类强分类（`catalog_code` 一级硬隔离）**：`RT9013` 是 LDO（`011501`），`9013` 往往是 BJT 三极管（`010503`）。一切系列归属、前缀扩搜、SQL 参数近邻与向量召回，**第一刀必锁 `catalog_code`**，严禁跨品类混并或串搜。
3. **硬数值走 SQL、软语义走向量、三者各归其位**：
   - 数值/区间/耐压/封装/基础库 → **100% 结构化 SQL**（统一 SI 基准单位 + `value_min / value_max` + 多工况点 + `unknown` 显式计数）；
   - 同系列兄弟（如 `RT9013 → RT9078 / RT9058`、`74CBTLV3257 → 74CBTLV3253`）→ 官方 `系列` 属性 / `catalog_code + 宽前缀` + `batchSearchDevices` 一跳扩搜；
   - 跨命名体系语义（如 `CH340 ↔ CP2102 ↔ FT232`）、子电路模块、跨器件避坑经验 → 复用现有双库 **FTS5 + 懒加载 ONNX 向量 + Reranker（阈值闸门，不达标注 0 条）**。
4. **零人工维护 SQL**：
   - **库 1 / 库 2**：广度优先重采冷启动 + 每次 `search_parts` 成功后按 `lcsc_id` 主键自动 **Write-Through 去重沉淀** + 自动派生新系列向量；
   - **库 3（模组）**：本地 Audit `pass` 自动收割 + 开源工程由人手动分好干净功能页 `.eprj3`、Agent 辅助解析体检打标录入；
   - **库 4（经验 Skill）**：90% 器件坑/模块坑就地挂在库 1 / 库 3，库 4 只存 ~10% 跨器件通用禁忌；100% 由 Agent 在对话纠偏 / Audit `fail→pass` 修复 / 精读 PDF 时草拟，人类只需一键确认或直接改 `.md`。

---

## 二、已确认数据源事实（实测 + JLCEDA Pro 4.1.128 核实）

### 2.1 三层采集与发现分工

| 层级 | 主源 | 备用/兜底 | 负责字段与能力 |
|---|---|---|---|
| **发现层（Discovery）** | **EDA 客户端 `lib_Device.batchSearchDevices`**（v4.1.103+ 官方内置，实查 4.1.128 支持） | `lib_Device.search` / `jlcsearch` / `easyeda` HTTP | 一次最多 **100 词批量搜**、每词 `offset 0~1000` 真分页、`basic`/`基础` 原生过滤、内置单位归一化、一步返回 `Supplier Part` + `symbol` + `footprint` 真伪校验；同一次 RPC 可顺手带一跳兄弟扩搜（如 `["RT9013-33GB", "RT90"]`、`["74CBTLV3257D", "74CBTLV"]`） |
| **实时商业层** | `wmsc.lcsc.com/ftps/wm/product/detail` | `cart.jlcpcb.com/.../getComponentDetail` | 一次拿到 `itemId (productId)` + 实时库存 + 阶梯价 + SMT `smtLabel`（基础/优选/扩展库），250ms 间隔稳定 |
| **官方全参层（Parametric Truth）** | `item.szlcsc.com/<itemId>.html` SSR (`__NEXT_DATA__`) | `jlcpcb`（仅 1% WAF 挑战页时兜底） | 全量 12~15 项 `paramList`（带稳定 `parameterCode`）+ `productRecord.encapsulationModel`（封装）+ `remark`（人话概述）+ `<h2>商品特性</h2>` 列表 + PDF 签名直链 |

### 2.2 实测踩坑红线（不可重犯）

1. **必须提取 `productRecord.encapsulationModel`**：`paramList` 里没有封装（989 颗实测 0/989），封装在 `productRecord.encapsulationModel`。
2. **83 个 `param_code` 混用多单位、14% 为范围值、存在多工况点**：
   - 如 `param_13309_nt`（压差）同时有 `1.3V@(1A)`、`240mV@(50mA)`、`160mV@(100mA)；320mV@(200mA)`、`6mV@(1mA)`；`param_13313`（噪声）同时有 `10uVrms` 和 `0.003%Vout`。
   - 必须按物理量纲归一化到统一 SI 基准单位，拆成 `value_min / value_max` + 多工况行 `(lcsc_id, param_code, point_idx)` + 结构化 `cond_num / cond_unit`，且区分不同量纲（`Vrms` vs `%Vout`）。
3. **跨品类 `param_code` 碎片化**：96 个同名参数跨品类对应不同编码（如 `工作温度` 62 个 code、`静态电流` 16 个），需 `canonical_key` 语义映射字典。
4. **识别 WAF 挑战页**：约 1% 页面返回 HTTP 200 但正文为 `<textarea id="renderData">var arg1=…`（无 `__NEXT_DATA__`），稳定复现、重试无用，需显式识别并回退 `wmsc / jlcpcb`。
5. **广度优先采集，杜绝头重脚轻**：禁止拿 `"LDO"` / `"0402"` 这类泛词去盲抓（曾塞入 448 颗零参数排针、18 颗重复 `1N4148`、0 颗 `RT90*`、0 颗 `74CBTLV3253`）。主动件用主流系列前缀池 + 单子型号配额上限；被动件用基础库/优选库 + 封装×E12/E24 规格矩阵。
6. **严禁对 `easyeda.com/api/products/.../components` 并发轰炸**：仅在 `wmsc` 拿不到 `itemId` 时兜底；缓存 `item_id` 后彻底移除热路径。
7. **绝不绕过 ACL / WAF**：不抓 `so.szlcsc.com` 与 MRO 机械商城。

---

## 三、四个逻辑库核心设计

### 库 1：单颗器件参数库（`lcsc-catalog.db` + 私有 `lcsc_datasheet_facts`）

- **`lcsc_parts`**：`lcsc_id PK`、`item_id`、`catalog_code NOT NULL`、`catalog_name`、`catalog_name_en`、`model`、`normalized_model`、`brand`、`brand_prefix`、`official_series`、`sub_series`、`series_id`、`package`、`library_type`、`stock`、`unit_price`、`description`、`feature_bullets_json`、`datasheet_url`、`param_count`、`source`、`fetched_at`。
- **`lcsc_attrs`**：`(lcsc_id, param_code, point_idx) PK`、`param_name`、`canonical_key`、`value_text`、`value_min`、`value_max`、`canonical_unit`、`raw_unit`、`cond_text`、`cond_num`、`cond_unit`；索引 `(canonical_key, value_min, value_max)` 与 `(param_code, value_min, value_max)`。
- **`lcsc_datasheet_facts`**（私有库）：`fact_id PK`、`lcsc_id`、`canonical_key`、`param_name`、`value_text`、`value_min`、`value_max`、`canonical_unit`、`cond_text`、`caveat`、`page_ref`、`quote`、`verified_at`。
- **Write-Through 自动养库**：`search_parts` 每次成功返回后，按 `lcsc_id` 主键自动去重 upsert 进 `lcsc-catalog.db`；本地缺失完整参数的 C 编号入低并发（并发 2）后台补拉队列，不阻塞主返回。

### 库 2：物料系列向量库与 5–8 条分槽选型雷达

- **品类强隔离 + 按系列去重**：`lcsc_series` 以 `catalog_code|sub_series` 为粒度（被动件 `0101*/0102*/0103*/0126*` 不进系列向量库），只嵌「品类名 + 系列名 + 商品概述 + 商品特性 + 官方 `功能特性` 标签」，不嵌纯数值串。
- **5–8 条分槽雷达（`getRelatedRadar`，强锁 `catalog_code`）**：
  - **槽位 A（2–3 坑，同系列兄弟）**：同 `catalog_code` + 同官方 `系列`（如 `74CBTLV` → `74CBTLV3253`）或同 `brand_prefix`（如 `RT90` → `RT9078 / RT9058`），按 `sub_series` 去重；
  - **槽位 B（2–3 坑，跨厂参数近邻 / 帕累托角点）**：同 `catalog_code` 锁核心定型锚点（LDO 锁 `vout`；电容锁 `容值+封装` 且 `耐压>=锚点`；电阻锁 `阻值+封装`；电感锁 `感值+封装`；MOS 锁极性；TVS 锁极性+相近 `Vrwm`），排除同前缀，选基础库/高库存代表 + 性能角点（低噪 / 低 Iq / 低压差 / 高耐压）；
  - **槽位 C（1–2 坑，同品类语义近邻）**：FTS5 / 向量召回跨命名体系兄弟（如 `CH340 ↔ CP2102 ↔ FT232`）；
  - 空槽自动让渡；每条附 **`diff_vs_anchor`**（同 `param_code` 逐项相减，隐藏相同项，客观展示 `参数名: 邻居值 (锚点: 锚点值)`）。

### 库 3：子电路模组 RAG 库（`subcircuit_modules`）

- **三层结构**：L1 语义索引 + L2 模板化蓝图（`U$1/R$1/C$1`，被动件附规格元组，`topology_hash` 锁核心 IC + 端口 + 连接拓扑 + `output_rails` 而忽略阻容厂商 `lcsc_id`）+ L3 相对布局骨架（`(dx, dy, rotation, mirror)`，不存死导线）。
- **出库实例化（`instantiate_module`）**：分配不冲突百位段 + 强制并发实时验库存/价格/UUID；**联动库 1/2**：被动件缺货从库 1 推荐基础库同规格替身，核心 IC 缺货返回 5–8 条选型雷达。
- **人机协作录入**：Audit `pass` 自动收割；开源工程由人手动拆好干净功能页 `.eprj3`，Agent 辅助解析、电气体检、起草摘要与取舍，人工确认入库。

### 库 4：经验 Skill RAG 库（`lessons/*.md` + 内存编译规则 + 向量）

- **瘦身定位**：单料坑挂库 1（`parts_memory.notes` / `lcsc_datasheet_facts`），单模块坑挂库 3（`key_tradeoffs`）；库 4 仅收 ~10% 跨器件通用禁忌。
- **Agent 主导维护**：对话纠偏 / Audit `fail→pass` Diff / 精读 PDF 暗坑 自动草拟 Markdown Skill 卡，人类仅做一键确认或直接编辑 `.md`。
- **4 处 chokepoint 被动拦截 + 4 条安全栓**：
  1. `subsession/route.ts`（派发任务书语义召回 + Reranker 阈值闸，关闭时退化为仅硬锚点/结构匹配）；
  2. `partsService.ts`（`search_parts` 返回候选 `< 0.5ms` 内存硬锚点附带 `pitfall_warning`）；
  3. `workflowService.ts`（`validateCircuitDesign` 校验料号+网名，`caution` 进警告，仅 `verified/board_proven` 的 `blocker` 才拦截且支持显式 `waiver` 豁免）；
  4. `edaAuditTidyService.ts`（`auditSchematic` 输出 ≤ 3 条针对性 `lesson_checklist`）；
  - 网名采用词边界正则匹配；按 `injected_count / adopted_count` 长期低采纳自动标 `stale` 降权。

---

## 四、分阶段实施清单

- **阶段 0（域 1 地基 + 工具链升级）**：
  - 升级 `lcscOfficial.ts`（封装 + WAF 识别 + 商品特性）；
  - 新建 `lcscParamParser.ts` + `lcscCatalogStore.ts`（`lcsc-catalog.db` + 归一化 SQL 查询 + 5–8 条差异雷达 + `lcsc_datasheet_facts`）；
  - 升级 `partsService.ts`（`batchSearchDevices` 优先 + 修四层挡板 + Write-Through 去重养库 + 附带雷达与避坑提示）；
  - 广度优先重采脚本 `scripts/harvest-lcsc-catalog.mjs`；
  - 清理 `yaml-contracts/SKILL.md` 过时 `canvas_region`。
- **阶段 1（域 2 + 域 3 最小闭环 + 工具流全打通）**：
  - 扩展 `parts-vectors.db` 支持多实体 `entity_embeddings`；
  - 新建 `subcircuitStore.ts`（L1/L2/L3 存储、拓扑去重、`instantiate_module` 含缺货联动域 1）；
  - 新建 `lessonSkillStore.ts`（`lessons/*.md` 读写、内存硬锚点编译、4 条安全栓、预置首批经典避坑 Skill）；
  - 接入 `server.ts` API、4 处 chokepoint 挂载、`eda-tools/index.ts` 新工具、`pinion-ui/lib/pi/roles.ts` 白名单及 `selection.md / orchestrator.md / lcsc-datasheet-review/SKILL.md` 工具调用流程。
- **阶段 2（后续迭代打磨）**：
  - Pinion UI 拖入手动分页 `.eprj3` 辅助录入面板 + 首批 20~30 开源 Seed Pack；
  - L3 相对布局骨架复原 + `.kicad_sch` 解析器 + 经验库老化清理面板。

## 五、明确不做

- 不再维护脆弱的 5 行全品类 `family_key` 碰撞正则；
- 不对被动件建向量索引、不用向量比较数值大小；
- 不在未达 Reranker 阈值时强塞 Top-K；
- 不缓存静态库存/价格作为最终下单依据（实例化与锁定必实时重验）；
- 不要求硬件工程师手动维护 SQL 或对百页 PDF 盲目切片 RAG；
- 不抓 `so.szlcsc.com`（ACL）与 MRO/机械商城（WAF）。
