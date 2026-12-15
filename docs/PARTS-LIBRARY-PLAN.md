# 硬件选型参数库、选型雷达与三域知识库 — 统一实施计划与现状契约

> 状态：统一 **1-SQL + 1-Vector** 架构已全面落地（v3 现行契约）
> 定位：以「激活 LLM 注意力 + 结构化确定性筛选 + 精读手册终审」为第一性原理，将单颗器件参数库、物料系列向量库、子电路模组 RAG 库与经验 Skill RAG 库统一收纳进 **1 个业务 SQLite + 1 个向量 SQLite + 1 个 Markdown Skill 目录**。

## 一、总体架构：4 个逻辑库 × 1 个业务 SQLite + 1 个向量 SQLite + 1 个 Skill 目录

| 物理载体 | 承载逻辑库与表结构 | 职责与特性 |
|---|---|---|
| **`parts-memory.db`**（统一业务主库，1-SQL） | **库 1（公私合一）**：`parts`（用 `trust_level: catalog \| candidate \| verified \| pinned` + `blacklisted` 区分公有目录与私有终身资产）+ `parts_attrs` + `parts_datasheet_facts` + `parts_fts`<br>**库 2 元信息**：`parts_series` + `parts_series_fts`<br>**库 3（模组）**：`subcircuit_modules` + `subcircuit_modules_fts`<br>**库 4（经验索引）**：`design_lessons` + `design_lessons_fts` | 公有可下载离线参数包与私有资产同表差量合并（`ATTACH` 合并时自动保护私有覆盖字段与更新鲜的官方属性）；支持 `< 1 MB` 导出纯私有资产备份包；启动时自动无损迁移旧 `lcsc-catalog.db`（备份为 `.migrated.bak`） |
| **`parts-vectors.db`**（统一向量库，1-Vector 严格 3 表） | `embedding_spaces`（空间元数据与容量）<br>`entity_embeddings`（按 `entity_type: part_series \| part \| module \| lesson` + `partition_key` 强隔离）<br>`series_vector_refs`（免 SQL 种子指针） | **纯派生缓存**，随包预置 `256d:int8` 种子向量包（`packages/agent-assets/memory/parts-vectors-seed.db`，~3.9 MB）；切换 Embedding 模型可一键 4 阶段全量重建并自动切换活跃空间；支持单空间清理/删除 |
| **`lessons/*.md`**（经验 Skill 源文件目录） | **库 4：规范卡（`guideline`）与避坑卡（`pitfall`）** | 极简 YAML Frontmatter + 人话 Markdown，Agent 自动草拟维护，人类可读可改，绝不要求工程师手维护 SQL |

### 核心第一性原理（4 条铁律）

1. **选型雷达 ≠ 严苛等价类**：LLM 本身权重里已有大量芯片知识，只是受限于立创关键词搜索的隧道视野（搜 `74CBTLV3257D` 只回 `3257`，搜 `RT9013-33GB` 只回 `RT9013`）。系统只需在返回精确命中的同时，附上 **5–8 条分槽选型雷达 + 相对锚点的关键参数差异**，激活 LLM 注意力；最终拍板与引脚核验永远交给 PDF 手册。
2. **品类强分类（`catalog_code` 一级硬隔离）**：`RT9013` 是 LDO（`011501`），`9013` 往往是 BJT 三极管（`010503`）。一切系列归属、向量分区（`partition_key = catalog_code`）、SQL 参数近邻与雷达召回，**第一刀必锁 `catalog_code`**，严禁跨品类混并或串搜。
3. **硬数值走 SQL、软语义走向量、三者各归其位**：
   - 数值/区间/耐压/封装/基础库 → **100% 结构化 SQL**（统一 SI 基准单位 + `value_min / value_max` + 多工况点 + `unknown` 显式计数；`±X` 对容差/温漂/频偏/ESD 存无符号半宽幅值 `[|X|, |X|]`，对双极物理电压/电流范围如 `Vgs = ±10V` 存有符号对称区间 `[-|X|, +|X|]`）；
   - 同系列与跨厂平替（如 `TPRT9013 ↔ RT9013`、`RT9013 → RT9078 / RT9058`、`74CBTLV3257 → 74CBTLV3253`、`APM32F103 ↔ STM32F103`）→ **向量优先 × 工程参数融合雷达**（`part_series` 免模型 `vec-to-vec` 检索 + `parts_attrs` 同品类工程参数近邻），彻底告别脆弱的前缀正则打地鼠；
   - 自由自然语言检索、子电路模块、跨器件避坑经验 → 统一 **FTS5 + 型号子串 + ONNX/API 向量 + Reranker**（派发召回设 Reranker 阈值闸，未达标返回 0 条）。
4. **零人工维护 SQL**：
   - **库 1 / 库 2**：广度优先采集离线参数包 + 每次 `search_parts` 成功后按 `lcsc_id` 主键自动 **Write-Through 去重沉淀** + 自动同步 `series_vector_refs` 与后台增量向量；
   - **库 3（模组）**：预置经典验证种子模组 + 本地 Audit `pass` 自动收割 + Pinion UI 支持「实测打板点亮 (`board_proven`)」与元数据编辑；
   - **库 4（经验 Skill）**：90% 单料/单模块坑就地挂在库 1 / 库 3，库 4 只存通用规范卡与 ~10% 跨器件禁忌；由 Agent 草拟或人类在 Pinion UI / `.md` 直接编辑，双向同步。

---

## 二、已确认数据源事实（实测 + JLCEDA Pro 4.1.128 核实）

### 2.1 三层采集与发现分工

| 层级 | 主源 | 备用/兜底 | 负责字段与能力 |
|---|---|---|---|
| **发现层（Discovery）** | **EDA 客户端 `lib_Device.batchSearchDevices`**（v4.1.103+ 官方内置，实查 4.1.128 支持） | `lib_Device.search` / `easyeda` HTTP | 一次最多 **100 词批量搜**、每词 `offset 0~1000` 真分页、`basic`/`基础` 原生过滤、内置单位归一化、一步返回 `Supplier Part` + `symbol` + `footprint` 真伪校验 |
| **实时商业层** | `wmsc.lcsc.com/ftps/wm/product/detail` | `cart.jlcpcb.com/.../getComponentDetail` | 一次拿到 `itemId (productId)` + 实时库存 + 阶梯价 + SMT `smtLabel`（基础/优选/扩展库），250ms 间隔稳定 |
| **官方全参层（Parametric Truth）** | `item.szlcsc.com/<itemId>.html` SSR (`__NEXT_DATA__`) | `jlcpcb`（仅 1% WAF 挑战页时兜底） | 全量 12~15 项 `paramList`（带稳定 `parameterCode`）+ `productRecord.encapsulationModel`（封装）+ `remark`（人话概述）+ `<h2>商品特性</h2>` 列表 + PDF 签名直链 |

### 2.2 实测踩坑红线（不可重犯）

1. **必须提取 `productRecord.encapsulationModel`**：`paramList` 里没有封装，封装在 `productRecord.encapsulationModel`。
2. **多单位、范围值、对称 `±` 与多工况点归一化**：
   - 如压差同时存在 `1.3V@(1A)`、`240mV@(50mA)`、`160mV@(100mA)；320mV@(200mA)`；噪声同时存在 `10uVrms` 和 `0.003%Vout`；频率稳定度存在 `±0.5ppm` 与 `±100ppb`。
   - 统一换算为标准 SI 基准单位，拆成 `value_min / value_max` + 多工况行 `(lcsc_id, param_code, point_idx)` + 结构化 `cond_num / cond_unit`，且区分不同量纲（`Vrms` vs `%Vout`）。
   - `±` 语义明确二分：容差/温漂/频偏/ESD（`tolerance` / `temp_coeff` / `freq_stability` / `esd` 及 `%`/`ppm`/`ppm/℃`/`dB`/`℃`）存无符号半宽幅值 `[|X|, |X|]`；双极物理量（如 `Vgs = ±10V`、`Vout = ±12V`）存有符号对称区间 `[-|X|, +|X|]`。
3. **跨品类 `param_code` 碎片化与正则优先级**：
   - 同名参数跨品类对应多个 `param_code`（如电感/磁珠/连接器/保险丝的 `额定电流` 有 15+ 个编码，统一映射为 `rated_current`；`频率稳定度 / 常温频差` 映射为 `freq_stability`，不能误落进 `frequency`；`反向工作电压 / 反向截止电压 / Vrwm` 必须排在 `工作电压 → vin` 之前）。
4. **识别 WAF 挑战页**：约 1% 页面返回 HTTP 200 但正文为 `<textarea id="renderData">var arg1=…`（无 `__NEXT_DATA__`），需显式识别并回退 `wmsc / jlcpcb`。
5. **广度优先采集，杜绝头重脚轻**：主动件用主流系列前缀池 + 单子型号配额上限；被动件用基础库/优选库 + 封装×E24/E96 规格矩阵，通过 `scripts/harvest-lcsc-catalog.mjs` 与 `scripts/harvest-passive-e96.mjs` 直接写入统一 `parts` / `parts_attrs` 表。
6. **严禁对 `easyeda.com/api/products/.../components` 并发轰炸**：仅在 `wmsc` 拿不到 `itemId` 时兜底；缓存 `item_id` 后彻底移除热路径。
7. **绝不绕过 ACL / WAF**：不抓 `so.szlcsc.com` 与 MRO 机械商城。

---

## 三、四个逻辑库核心设计（现行代码口径）

### 库 1：单颗器件参数与私有资产统一表（`parts-memory.db`：`parts` + `parts_attrs` + `parts_datasheet_facts`）

- **`parts`（公私合一）**：
  - 公有目录列：`lcsc_id PK`、`item_id`、`catalog_code NOT NULL`、`catalog_name`、`catalog_name_en`、`model`、`normalized_model`、`brand`、`brand_prefix`、`official_series`、`sub_series`、`series_id`、`package`、`library_type`、`stock`、`unit_price`、`description`、`feature_bullets_json`、`datasheet_url`、`param_count`、`source`、`fetched_at`；
  - 私有资产覆盖列：`trust_level`（`catalog | candidate | verified | pinned`）、`blacklisted`、`eda_device_uuid`、`datasheet_path`、`value`、`pins_json`、`params_json`、`tags_json`、`notes`、`summary`、`projects_json`、`use_count`、`last_used_at`、`created_at`、`updated_at`、`content_hash`。
  - 公开目录更新/离线包合并绝不覆盖已有私有字段；查询统一 `FROM parts` 按 `scope`（`all | private | pinned | verified | candidate | blacklisted`）过滤。
- **`parts_attrs`**：`(lcsc_id, param_code, point_idx) PK`、`param_name`、`canonical_key`、`value_text`、`value_min`、`value_max`、`canonical_unit`、`raw_unit`、`cond_text`、`cond_num`、`cond_unit`；索引 `(canonical_key, value_min, value_max)` 与 `(param_code, value_min, value_max)`。
- **`parts_datasheet_facts`**：`fact_id PK`、`lcsc_id`、`canonical_key`、`param_name`、`value_text`、`value_min`、`value_max`、`canonical_unit`、`cond_text`、`caveat`、`page_ref`、`quote`、`verified_at`。
- **Write-Through 自动养库**：`search_parts` 每次成功返回后，按 `lcsc_id` 主键自动去重 upsert 进 `parts-memory.db`；缺失完整参数的 C 编号入低并发后台补拉队列，同时实时更新 `series_vector_refs` 并异步同步 `part_series` 向量。

### 库 2：物料系列向量库与向量×参数融合选型雷达（`parts_series` + `entity_embeddings(part_series)` + `series_vector_refs`）

- **品类强隔离 + 按工艺家族/系列聚合（被动件统一口径）**：
  - 主动件以 `catalog_code|sub_series` 为粒度（如 `011501|RT9013`、`013209|74CBTLV3257`）；
  - **被动件（`0101* / 0102* / 0103* / 0126*`）明确口径**：**绝不按 E96 单颗阻容值建向量**（不用向量比较阻容感值大小），而是由 `extractPassiveSeriesFamily()` 剥离具体阻值/容值/感值后缀后，按**厂家工程工艺家族**聚合入 `parts_series` 与系列向量库（如厚声 `0402WGF`、村田 `GRM155`、三星 `CL10B`、顺络 `SWPA4018S`、Coilcraft `1210POC`，当前全库仅 ~650 个工艺家族向量），实现“同工艺家族跨厂雷达”；单颗具体阻容感值与耐压精确筛选仍 100% 走 `parts_attrs` SQL 数值索引。
  - 系列向量仅嵌「品类名 + 系列名 + 商品概述 + 商品特性 + 官方 `功能特性` 标签」，不嵌纯阻容数值串；默认随包种子采用 `embeddinggemma-2-ONNX · 256d · int8`（`parts-vectors-seed.db`，~3.9 MB）。
- **三层部署档位 & GPU 加速**：
  - **Lite 零模型档**：仅用随包 `parts-vectors-seed.db` 做免模型 `vec-to-vec` 雷达（`< 1 ms`）+ 可选本地 Reranker；
  - **Standard 本地 ONNX 档**：`embeddinggemma-2-ONNX`（Windows 默认/推荐 **WebGPU**，q4 实测比 CPU 快 5×）+ `gte-multilingual-reranker-base`（q8 默认走 CPU，~100 ms / 12 条）；
  - **Pro 外部 API 档**：支持 SiliconFlow / OpenAI / OpenRouter / Mistral AI（`mistral-embed` / `codestral-embed`）/ 智谱 / Jina / Cohere / 本地 vLLM & Ollama，并可在 Pinion UI 中管理多个向量空间与一键全量重建。
- **分槽选型雷达（`getRelatedRadar`，强锁 `catalog_code`）**：
  - 同系列成员列表 + 向量优先跨厂语义平替 + 同品类工程参数近邻（含低噪 / 低 Iq / 低压差 / 基础库高库存帕累托角点），每条附 **`diff_vs_anchor`** 客观差异表。

### 库 3：子电路模组 RAG 库（`subcircuit_modules` + `entity_embeddings(module)`）

- **三层结构**：L1 语义索引 + L2 模板化蓝图（`U$1/R$1/C$1`，被动件附规格元组，`topology_hash` 锁核心 IC + 端口 + 连接拓扑 + `output_rails` 而忽略阻容厂商 `lcsc_id`）+ L3 相对布局骨架（`(dx, dy, rotation, mirror)`，不存死导线）。
- **出库实例化（`instantiate_module`）**：分配不冲突百位段 + 强制并发实时验库存/价格/UUID；被动件缺货从库 1 推荐基础库同规格替身，核心 IC 缺货返回选型雷达。
- **冷启动与沉淀**：随包预置经典种子模组（`packages/agent-assets/subcircuits/seed-modules.json`），Audit `pass` 自动收割，Pinion UI 提供「子电路模块」管理页与一键「实测打板点亮 (`board_proven`)」。

### 库 4：经验与规范 Skill RAG 库（`lessons/*.md` + `design_lessons` + `entity_embeddings(lesson)`）

- **瘦身与双类定位**：分为规范卡（`kind: guideline`, `pinned: true`）与避坑卡（`kind: pitfall`）；单料坑挂库 1（`parts.notes` / `parts_datasheet_facts`），单模块坑挂库 3（`key_tradeoffs`），库 4 收录跨器件通用规范与禁忌（随包预置 5 份核心规范卡 + 10 份经典硬件避坑卡）。
- **Agent 主导维护 + UI 双向编辑**：对话纠偏 / Audit `fail→pass` Diff / 精读 PDF 暗坑自动草拟 `.md` 卡片，Pinion UI 提供「经验与避坑」管理页实时增删改并双向写回 `.md` + 触发后台重嵌。
- **4 处 chokepoint 被动拦截 + 4 条安全栓**：
  1. `subsession/route.ts`（`selection / script / audit` 派发语义召回 + Reranker 阈值闸 `0.55`，未达标返回 0 条）；
  2. `partsService.ts` / `/api/parts/catalog` / `/api/memory/parts/search`（`< 0.5 ms` 内存硬锚点附带 `pitfall_warning`）；
  3. `workflowService.ts`（`validateCircuitDesign` 校验料号+网名，`caution` 进警告，仅 `verified/board_proven` 的 `blocker` 才拦截且支持显式 `waiver` 豁免）；
  4. `edaAuditTidyService.ts`（`auditSchematic` 输出 ≤ 3 条针对性 `lesson_checklist`）；
  - 网名采用词边界正则匹配；按 `injected_count / adopted_count` 长期低采纳自动标 `stale` 降权（`guideline` / `pinned` 豁免）。

---

## 四、实施进度总览

- **已完成**：
  - 统一 **1-SQL (`parts-memory.db`) + 1-Vector (`parts-vectors.db` 3 表)** 存储层、旧库无损自动迁移、`.db` 差量合并与 `< 1 MB` 私有导出；
  - `lcscParamParser.ts` + `lcscCatalogStore.ts`（SI 单位与对称 `±` 规范化、跨品类 `canonical_key`、向量×参数融合雷达、被动件工艺家族聚合）；
  - `partsMemoryService.ts` 全库混合 RAG（支持 `all` / 私有全 scope、型号子串 + FTS5 + 系列向量 + Reranker）与 4 实体统一重建管道；
  - 本地 ONNX **WebGPU** 加速 + 真实运行设备/回退告警透出 + 外部 API（含 SiliconFlow / OpenAI / OpenRouter / Mistral AI / 智谱 / Jina / Cohere / vLLM / Ollama）模型选择器；
  - 冷启动种子包（8 个验证子电路模组 + 5 份核心规范卡 + 10 份经典避坑卡）与 Pinion UI 统一三标签知识库（`器件库` / `子电路模块` / `经验与避坑`）+ 向量空间可视化管理面板。
- **持续演进**：
  - 广度优先扩充离线参数包（目标 ≤ 500 MB 分发包，补齐各品类与晶振/TCXO/时钟/传感/E96 被动件覆盖）并同步刷新种子向量包；
  - Pinion UI 拖入 `.eprj3` 辅助切片录入面板、L3 相对布局骨架复原与 `.kicad_sch` 解析器。

## 五、明确不做

- 不再维护脆弱的跨厂前缀碰撞正则，改由同品类向量×参数融合驱动；
- **绝不按被动件 E96 单颗阻容感值建向量、绝不用向量比较数值大小**（被动件仅按工艺家族聚合进 `parts_series` 向量，精确数值筛选严格走 SQL）；
- 不在未达 Reranker 阈值时强塞 Top-K；
- 不缓存静态库存/价格作为最终下单依据（实例化与锁定必实时重验）；
- 不要求硬件工程师手动维护 SQL 或对百页 PDF 盲目切片 RAG；
- 不抓 `so.szlcsc.com`（ACL）与 MRO/机械商城（WAF）。
