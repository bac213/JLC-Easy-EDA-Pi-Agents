# 立创参数库与选型检索 — 实施计划

> 状态：方案已收敛，待执行
> 起因：现有 `partsMemoryService` 的混合 RAG（FTS5 + 向量 + RRF + rerank）在选型链路上没有位置；
> 真正需要的是「立创官方参数的结构化库 + SQL 过滤」。

## 一、目标（一句话）

**选型走结构化参数库（SQL 数值过滤 + 排序），手册走 RAG，两者不互相掺。**

- 选型：`WHERE family='ldo' AND vout=3.3 AND dropout_mv<=200 ORDER BY psrr_db DESC` → 直接给出候选型号
- 手册：读过的 PDF 结论带出处留档（`{lcsc_id, 参数, 值, 页码, 原文}`），下次不重读

不做的：用向量检索器件参数（数值是偏序关系，向量表达不了）；用向量做品类定位（`catalogCode` 精确匹配是 100%）。

## 二、已确认事实（全部实测，勿再重复验证）

### 2.1 官方数据链路（3/3 通，无需密钥、无需签名、不绕 ACL）

```bash
# ① 立创编号 → 商品 ID（两条路，先用 a）
# a) wmsc（稳，实测 25/25 命中，几乎不限流）
GET https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=<C编号>
    Header: Referer: https://www.lcsc.com/
    → result.productId  = itemId （与 b 返回的值一致）
# b) easyeda（兜底，突发会 403 限流）
GET https://easyeda.com/api/products/<C编号>/components
    Header: Referer: https://easyeda.com/
    → result.szlcsc.id  = itemId （例：C39833137 → 41565350）

# ② 商品 ID → 商品页 SSR 数据（页面是预渲染的，参数整块写在 HTML 里）
GET https://item.szlcsc.com/<itemId>.html
    Header: Referer: https://www.szlcsc.com/
    → <script id="__NEXT_DATA__" type="application/json" crossorigin="anonymous">{...}
      JSON: .props.pageProps.webData
```

`webData` 结构：

| 字段 | 内容 |
|---|---|
| `paramList[]` | `parameterName` / `parameterCode` / `parameterValue` / `parameterDetailValue` |
| `productRecord` | `productModel` / `productName` / `stockNumber` / `productArrange` / `productWeight` / **`remark`（人话描述，厂商简介，长文不截断）** |
| `currentCatalog` | `catalogName`(中文) / `catalogNameEn` / `catalogId` / `catalogCode` / `groupProductCount` |
| `brandVO` | 品牌（中文名/英文名） |
| `pdfFileDetailVO` | `fileUrl`（半截路径）+ `urlSign`（签名串），拼 `https://atta.szlcsc.com` + `fileUrl` + `urlSign` 实测 200 / application/pdf |

注意：`__NEXT_DATA__` 的 `<script>` 标签带 `crossorigin="anonymous"`，正则必须写成 `<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>`。

### 2.1b 限流实测（决定采集节奏，踩过两次封禁）

| 目标 | 实测 |
|---|---|
| `easyeda.com/api/products/...` | **最脆**：并发 5 路约 20 次后 403；串行 700ms 间隔跑到第 19 颗也 403。冷却约 **4 分钟**才恢复。403 时带不带 Referer 都一样 |
| `wmsc.lcsc.com/ftps/wm/product/detail` | 25/25 连发无封，250ms 间隔稳定 |
| `item.szlcsc.com/<id>.html` | 25/25 连发 **全部 200**，响应 30~40ms，页面 126~156KB |
| 冷启动 | 进程内**首次**连某个域名会慢 3~11s（同一 URL 重跑 28ms），属连接建立开销，不是某颗料的问题 |

结论：**itemId 恒定 → 必须落库缓存**。缓存后每颗料只剩一次 item 页请求，容易限流的 easyeda 完全不在热路径上。

### 2.2 参数编码（稳定 ID，优于中英文键名）

| parameterCode | parameterName | 示例值 |
|---|---|---|
| `param_13309_nt` | 压差 | `480mV@(500mA)` |
| `param_13312_nt` | 电源纹波抑制比(PSRR) | `92dB@(10kHz)` |
| `param_13313` | 噪声 | `8.5uVrms` |
| `param_13310_n` | 静态电流(Iq) | `22uA` |
| `param_13306_s` | 输出电压 | `5V` |
| `param_13311_n` | 输出电流 | `500mA` |
| `param_13305_n` | 工作电压 | `20V` |
| `param_13317_st` | 工作温度 | `-40℃~+150℃@(TJ)` |

**`输入数/输出数`**（信号开关类）：`8/2` = 8 入 2 出 = 2 组 4:1；`4/8` = 4 入 8 出 = 4 组 2:1。
语义一致，都是「输入数/输出数」，**不是顺序不统一**（此前误判过，已纠正）。

### 2.3 品类编码（层级，可前缀枚举）

| catalogCode | catalogName | groupProductCount |
|---|---|---|
| `01` | 电容/电阻/电感 | — |
| `0102` | 电容 | — |
| `010201` | 贴片电容(MLCC) | 547453 |
| `011501` | 线性稳压器(LDO) | 65451 |
| `013209` | 信号开关/编解码器/多路复用器 | 5425 |

英文品类名对不上搜索（`Chip Resistors` / `TVS Diodes` / `Crystal Oscillators` 在 jlcsearch 搜 0 条），**品类一律用 catalogCode**。

### 2.4 三个数据源的优劣（已实测）

| 源 | 参数 | 键名 | 覆盖 | 结论 |
|---|---|---|---|---|
| `item.szlcsc.com` SSR | 12 项，含 PSRR/压差/噪声/RAM | 中文 + parameterCode | 全 | **主源** |
| `cart.jlcpcb.com/.../getComponentDetail` | `attributes` 12 项，含 PSRR/压差/噪声 | 英文 | LDO 抽样 97~100% | 备用源 |
| `wmsc.lcsc.com/.../detail` | 9 项粗参数 | 中文 | 缺 PSRR/压差/噪声 | **不该当主源** |
| `jlcsearch.tscircuit.com` | `description` 值串（无键名） | 无 | 索引残缺 | 只用于发现料号 |

jlcsearch 具体缺陷：
- 无分页参数，单次最多 500 条
- 索引残缺：`GM12071ARDZ` 搜 0 条（官方有 C39833137/C39833138）
- `q=0402` 裸数字返回 0，需加引号 `"0402"`
- `is_basic=1` 参数有效，但全量只有 **131 颗**（与 `componentLibraryType=base` 抽样 20/20 一致）

### 2.5 立创基础库 = 131 颗

不是两千级别。131 颗里六成是阻容（Ceramic Capacitors 28 + Chip Resistor 51）。
基础库基本不含 LDO / MCU / 接口芯片——凡是要挑性能的，全在扩展库。

### 2.6 现有代码的四层挡板（同一个模式：好数据排在参数串后面）

`packages/agent-daemon/src/tools/partsService.ts`：

1. **调用层** `fetchLcscDetail()`：`wmsc` 成功即 return，`jlcpcb` 只在 wmsc 失败时兜底 → 全参数源永不启用
2. **合并层** `mergePartDetailRecords()`：`paramVOList` 只在 primary 为空时才用 secondary → 名为 merge，实为 coalesce（填空）；`hasWmsc`/`hasJlcpcb` 标记写了但用不上
3. **消费层** `maxParams = compactMode ? 4 : 8`：9 项砍到 8，batch 砍到 4
4. **描述层** `extractCompactSummary()`：优先级 `productIntroEn || productDescEn || seedDesc`，而 `productIntroEn` 永远是非空参数串 → EDA/厂商的人话描述永不启用；且截断 140 字符
5. **缓存层** `DETAIL_CACHE_TTL_MS = 30 * 60 * 1000`：缺参数的版本被固化 30 分钟

共同病根：**用「存在即胜出」判定，不问内容完整性。** 主源恰好是永远非空的那个。

### 2.7 其他已确认事实

- `plan.yaml` **无 schema 校验**，`power_rails` 在 `packages/protocol/src` 和 `packages/agent-daemon/src` **零引用**；电源树只活在 `plan.md` 的人读表格里
- EDA 侧只有 `lib_Device.search` / `getByLcscIds` / `get`，**没有参数筛选 API**
- `so.szlcsc.com/globalSearch/query` 有 ACL（`403 非法ACL-URL请求`），加 Referer / POST 均无效 → 不要走
- MRO / 机械商城有 WAF（`acw_sc__v2`），按合规原则不绕

## 三、分阶段任务

### 阶段 0：封官方链路 —— ✅ 已完成

产物 `packages/agent-daemon/src/tools/lcscOfficial.ts`（+ 离线测试 `test/lcsc-official.test.mjs`，8/8 通过）：

```ts
fetchOfficialPart(code, opts?): Promise<LcscOfficialPart | null>   // 拿不到返 null，从不抛
fetchOfficialPartWithDiag(code, opts?)                             // 带 error 原因，采集用
resolveItemId(code, opts?)                                         // wmsc 优先 → easyeda 兜底
// 另有 parseItemId / parseWmscProductId / parseWebData / extractAttrs / buildDatasheetUrl / normalizeLcscId
// opts.itemId 可直接传缓存值，跳过解析步骤
```

`LcscOfficialPart` 字段：`lcscId / itemId / catalogCode / catalogName / catalogNameEn / productModel / productName / description / stock / brand / attrs[{code,name,value}] / datasheetUrl / fetchedAt`。

实测验收（20 颗跨 8 个品类，串行）：

| 项 | 结果 |
|---|---|
| 通率 | **20/20**（连跑两轮都是 20/20） |
| 单颗耗时 | median **366~373ms**，多数 300~700ms；唯一例外是进程内首连 3~11s |
| `C39833137` 三项关键参数 | `param_13309_nt=480mV@(500mA)`、`param_13312_nt=92dB@(10kHz)`、`param_13313=8.5uVrms` **逐字命中** |
| 参数条数 | 12 项全进（`extractAttrs` 不截断），`C725932` 排针 15 项 |
| `remark` 人话描述 | 拿到（GM12071 的 CMOS/低压差那段），未截断 |
| 规格书 | 25 颗里 24 颗有 PDF 直链，`C2653268` 官方页本身没挂 PDF |
| torture test 素材 | `C2653268 = SN74CB3Q3253PWR`，`输入数/输出数=8/2`、`工作电压=2.3V~3.6V`、`tpd=0.18ns@3.3V,50pF` |

顺手摸到的品类参数密度（影响阶段 2/4 的预期）：

- MLCC 只有 4 项：`param_10951_n`容值 / `param_10952_s`精度 / `param_10953_n`额定电压 / `param_10954`温度系数。
  → 第 4 题（0402 100nF 16V X7R）够用，靠这 4 项就能全筛。
- 贴片电阻 7 项：阻值 / 精度 / 功率 / 工作电压 / 温度系数 / 工作温度 / 电阻类型。
- LDO 12 项：含 PSRR / 压差 / 噪声 / Iq / 功能特性 / 工作温度。
- 信号开关 8 项：含 `输入数/输出数`、`传播延迟(tpd)`、`静态电流`、`系列`。

### 阶段 1：修三层挡板（让参数真能进库）

改 `partsService.ts`：
1. `fetchLcscDetail` 改为并行调 `[official, jlcpcb, wmsc]`，`Promise.allSettled`，合并时取参数条数最多的那份，**不是"存在即返回"**
2. `mergePartDetailRecords` 的 `paramVOList` 改成按 `parameterCode`/名称去重后的**并集**
3. `maxParams` 改为按品类白名单保留关键项（LDO 必留 PSRR / 压差 / 噪声 / Iq / 输出电流），不按个数砍
4. `extractCompactSummary` 优先级改为 `seedDesc || productDescEn || productIntroEn`，描述单独存字段，不塞 140 字 `summary`
5. 缓存元数据加 `paramCount`；`paramCount` 低于品类期望值时，命中缓存也要补拉

**验收**：`C39833137` 入库后，库里的参数必须含 PSRR / 压差 / 噪声三项；补一条测试锁住"12 项必须全进"。

### 阶段 2：建库（表结构）

```sql
CREATE TABLE lcsc_parts (
  lcsc_id TEXT PRIMARY KEY,
  item_id INTEGER,
  catalog_code TEXT NOT NULL,
  catalog_name TEXT, catalog_name_en TEXT,
  family TEXT,                       -- 由 catalog_code 映射，见下
  model TEXT, name TEXT, brand TEXT,
  stock INTEGER,                      -- 快照，带 fetched_at
  datasheet_url TEXT,
  fetched_at INTEGER NOT NULL,
  source TEXT
);
CREATE INDEX idx_parts_catalog ON lcsc_parts(catalog_code);
CREATE INDEX idx_parts_family  ON lcsc_parts(family);

CREATE TABLE lcsc_attrs (
  lcsc_id TEXT NOT NULL,
  param_code TEXT NOT NULL,           -- parameterCode，稳定 ID
  param_name TEXT NOT NULL,           -- 中文键名，仅展示
  value_text TEXT NOT NULL,           -- 原始值，如 480mV@(500mA)
  value_num REAL,                     -- 归一化数值，如 480
  value_unit TEXT,                    -- mV
  cond_text TEXT,                     -- 测试条件，如 500mA / 10kHz
  PRIMARY KEY (lcsc_id, param_code)
);
CREATE INDEX idx_attrs_code_num ON lcsc_attrs(param_code, value_num);

CREATE TABLE lcsc_families (
  catalog_code TEXT PRIMARY KEY,
  family TEXT NOT NULL,
  expected_params TEXT                -- JSON 数组：该族必须有的 paramCode
);
```

设计要点：
- **`value_num` + `value_unit` + `cond_text` 三者必须同时存在**。`480mV@(500mA)` 拆成 `480 / mV / 500mA`；PSRR 带频率条件。**只存数值不带条件，`120mV@(100mA)` 和 `220mV@(200mA)` 就没法比。**
- `NULL` 必须与「不达标」区分开：SQL 里写 `value_num IS NOT NULL AND value_num <= 200`，且单独返回 unknown 计数。
- 不用 EAV 的 `attr` 字符串做 join 键，用 `param_code`（稳定）。

### 阶段 3：采集

顺序：
1. **基础库 131 颗全量**（`jlcsearch ?is_basic=1` 或 EDA 本地库）
2. **优选库 500 颗**（`is_preferred=1`，打满上限）
3. **扩展库按品类补**：LDO / MLCC / 电阻 / 二极管族 / MOSFET / MCU / 接口 / 晶振，每类按 `stock` 降序 50~100 颗
4. **合计约 1500 颗**，`fetchOfficialPart` 逐颗采；`item_id` 落 `lcsc_parts` 后重跑只走 item 页

采集节奏（见 2.1b 实测，别用并发 5 硬撞）：
- `itemId` 解析走 wmsc（`resolveItemId`），不碰 easyeda；解析出的 `item_id` 立刻落库，重跑直接 `{ itemId }` 传入
- item 页实测 25 连发无限流，可用**并发 3 + 每颗间隔 200ms**；总耗时估算：1500 × 400ms ÷ 3 ≈ **4 分钟**
- 一旦出现 `HTTP 403`（只可能来自 easyeda 兜底路径）→ 整批退避 5 分钟再续，别重试放大
- `fetchOfficialPartWithDiag` 的 `error` 必须落日志，用来区分「网络」/「这颗不存在」/「页面结构变了」

采样原则：`is_basic` > `is_preferred` > `stock` 降序，同时覆盖主流封装（0402/0603/0805/SOT-23/SOD-123/QFP/QFN）。

**验收**：库里 ≥ 1400 颗；每颗参数条数 ≥ 4；随机抽 20 颗人工核对型号/封装/关键参数，错误 0。

#### 首次实测（1000 颗，并发 8，已完成）

| 项 | 结果 |
|---|---|
| 通率 | **989/1000**（272s，3.67/s，峰值 4.84/s） |
| 参数 | 累计 9419 条，平均 **9.5 条/颗**，峰值 16 条 |
| 品类 | **69 个** catalogCode（电阻 113 / MCU 90 / LED 67 / LDO 57 / TVS 56 / EEPROM 52 / MLCC 51 …） |
| 规格书 | 891/989 有 PDF 直链；有描述 902/989 |
| 落盘 | `tmp/lcsc-harvest/parts.jsonl`（`tmp/` 已被 gitignore） |

LDO 族关键参数覆盖（57 颗）：输出V / 输出I / 工作V 100%，Iq 96%，压差 93%，**PSRR 84%，噪声只有 60%**。
→ 噪声阈值 60% 的料是 "unknown"，SQL 必须 `value_num IS NOT NULL AND value_num <= X`，不能把 unknown 当不达标。

失败与空洞的真相（逐颗复查过）：

- **11 颗失败 = WAF 挑战页**（`<textarea id="renderData">var arg1=…`，23KB 假页面，HTTP 200）。集中在 XT60/XT30 航模插头等老页面，**稳定复现、重试 3 次仍失败，不是限流**。wmsc 对这些有 2~3 条粗参数（颜色/类型/接口形态）+ PDF，可兜底。
- **10 颗 `paramList` 真的是空数组**（TPS2546 功率电子开关、部分 LED/光耦）。wmsc 也是 0 条 → 真空洞，参数只在手册里。
- 两处合计 21 颗，占 2.1%，是「数据源没有」而不是「我们没取到」。

### 阶段 4：试验（5 题定生死）

| # | 需求 | 预期 | 考什么 |
|---|---|---|---|
| 1 | 3.3V LDO，压差 < 200mV，Iq < 100uA | ME6211 系列 / GM12071 | 数值过滤 |
| 2 | 3.3V，4:1 双通道 FET 总线开关 | **C2653268 (SN74CB3Q3253)** | `输入数/输出数=8/2` 的解析 |
| 3 | 5V 进 3.3V 出，噪声 < 20uVrms | GM12071（8.5uVrms） | 单位归一化 |
| 4 | 0402 100nF 16V 以上 X7R | 基础库 MLCC | 被动件五元组 |
| 5 | 5V 双向 TVS，SOT-23 | 某颗 ESD 阵列 | 跨品类通用性 |

判定：**top5 里有没有那颗该有的**。没有就分三种原因查——缺字段 / 缺料 / 阈值写错，修法完全不同。

第 2 题是 torture test（此前把 3257 误判成 4:1 双通道，翻过车）。

### 阶段 5（可选）：接回 Agent

- `search_parts_memory` 的实现从"混合 RAG"换成"查 `lcsc_parts` + SQL 过滤"，**工具签名不变**（`query` / `package` / `basic_only` / `verified_only`），Agent 侧零改动
- 观察 1~2 个月，确认没人要语义检索，再删 `@huggingface/transformers` 那条 ONNX 链路（embedding / reranker / summarizer / RRF）
- **先停投不删**：删代码是拿工期赌，没必要

### 阶段 6（可选）：`plan.yaml` 加电源约束

```yaml
power_rails:
  - name: VDD_3V3
    output: 3.3V
    current_budget_ma: 500
    source: VBUS_5V
    constraints:
      dropout_budget_mv: 300
      noise_budget_uvrms: 100
      psrr_min_db: 60
```

`power_rails` 目前在 protocol/daemon 里零引用，加字段前要先定 schema。

## 四、已知陷阱（踩过的坑）

1. **不要用 jlcsearch 判"有没有这颗料"**。它索引残缺，`GM12071ARDZ` 在官方有（C39833137/C39833138），它搜 0 条。
2. **不要用 `q=品类英文名` 搜品类**。`Chip Resistors` / `TVS Diodes` / `Crystal Oscillators` 全 0 条。用 `catalogCode` 或官方 SSR 里的 `currentCatalog`。
3. **不要把 `Number of lines` / `通道数` 直接当语义用**。要看中文键名 `输入数/输出数`，或 `parameterCode`。
4. **不要只读 `erpComponentName` 就断言"这颗料没有描述"**。它是短名/参数串；描述在商品页 SSR 的 `productName` 或厂商简介里。
5. **不要用"我的接口查不到"等同于"数据不存在"**。这个错误在本项目里犯过四次（PSRR 缺失、GM12071 搜不到、国产料无描述、基础库 2000 颗），全部被数据推翻。
6. **不要给数值建向量索引**。文本 embedding 对数值没有序关系，`240mV` 和 `1.3V` 的向量距离不表示大小。向量库都是"向量召回 + 标量过滤"两条腿。
7. **`describe` / `productIntroEn` 是值串，不能当描述嵌**。两条同品类料的 Jaccard 相似度 0.409，共享的 9 个 token 全是温度/电压/品类名/ROHS；决定拓扑的 `4/8` vs `8/2` 分词后直接消失。拿自然语言需求去查这个字段，重叠 0/8。
8. **看见 200 不等于拿到页面**。约 1% 的商品页返回 23KB 的 WAF 挑战页（`<textarea id="renderData">var arg1=…`），没有 `__NEXT_DATA__`。它**稳定复现、重试无用**，只能换源（wmsc / jlcpcb）兜底，别当限流去退避。
9. **参数条数为 0 是真的 0**，不是解析丢字段。`paramList: []` 的料（功率电子开关、部分 LED/光耦）参数只写在手册里，这类料只能走手册链路。

## 五、明确不做

- 不做向量检索选型（数值靠 SQL）
- 不抓 `so.szlcsc.com`（ACL）与 MRO/机械商城（WAF，合规不绕）
- 不为几百个 `catalogName` 各建一套宽表（用 `family` 映射 + `lcsc_attrs`）
- 不一次性铺全品类（先三族：阻容 / LDO / 二极管，再按需扩）

## 六、参考

- 官方商品页 SSR 的用法来源：`https://www.beihong.wang/posts/lcsc-part-params-without-api-key`
- 嘉立创开放平台（正式 API，需签名，仅在下单/权威库存时用）：`https://open.jlc.com/`
