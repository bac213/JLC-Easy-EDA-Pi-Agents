---
lesson_id: selection-datasheet-and-ref-spec
kind: guideline
title: "立创四库协同选型、PDF 手册精读与知识反哺规范"
stages: ["selection"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["选型","search_parts","query_parts_catalog","related_radar","fetch_datasheet","PDF","手册","record_datasheet_fact","subcircuit"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 立创四库协同选型、PDF 手册精读与知识反哺规范

> 适用场景：选型子会话执行器件检索、结构化参数过滤、选型雷达比对、PDF 手册精读与知识沉淀时查阅。

## 1. 四步查库顺序（从复用与硬指标到现货核验）
1. **复用已验证资产**：经典功能电路先查 `search_subcircuits`（命中可用 `instantiate_subcircuit` 按已有模块自动连续顺延分配不冲突短位号并实时核验库存与缺货替身）；当记忆库已开启且 `search_parts_memory` 在当前可用工具中时，再查 `search_parts_memory(query, package?, basic_only?, verified_only?)`（未开启时直接跳过）。
2. **硬性电气指标走强品类 SQL**：涉及压差、噪声、PSRR、静态电流、容值/耐压、输入输出比值（如 `8/2`）等硬约束时，优先调 `query_parts_catalog(catalog, filters, package?, basic_only?, sort_by?)`（严格按 `catalog_code` 隔离，关注返回的 `unknown_counts`）。
3. **在线核验现货 + 读懂 `related_radar`**：
   - `search_parts` 关键词保持简短精准（2~3 词），单轮并行控制在 2~4 次以内；
   - 核验多颗 C 编号的实时库存、封装或符号引脚时，合并成单次 `search_parts(lcsc_ids=[...], inspect_eda_lib=true)`；
   - 优先选择实时库存充足、价格合理且 `has_eda_footprint: true`（带 `eda_device_uuid`）的器件；
   - 认真查看 `related_radar`（5~8 条同系列兄弟与跨厂差异亮点，用于打破关键词隧道视野，**不代表可直接替代**，发现更佳型号须再查手册确认）及 `pitfall_warning` / `pitfall_warnings` 避坑告警。

## 2. PDF 数据手册定向精读（严格克制截屏）
- 对核心 IC 必须调用 `fetch_datasheet(lcsc_id)` 下载官方 PDF 到 `.eda-agent/datasheets/`。
- **禁止一次通读百页 PDF**：先用文本工具（`mcp__pdf_reader__read` / `search`）查目录（前 1~3 页），按页码精准核验 4 个必查章节：
  1. **Pin Configuration / Pin Functions**（逐脚核对引脚号与名称）
  2. **Absolute Maximum Ratings**（极限耐压与功耗）
  3. **Recommended Operating Conditions**（工作电压、压差、使能电平）
  4. **Typical Application Circuit & Internal Equivalent Circuit**（推荐外围阻容电感，以及保护器件内部等效二极管拓扑与掉电/冷插拔倒灌路径）
- 仅当纯文本无法识别引脚图或电路框图时，按单页调 `mcp__pdf_reader__inspect`（`scale <= 3`，单模块总截图不超过 **2~3 张**）。

## 3. 交付证据与知识反哺
- `design.md` 必须列出：选型对比表、手册页码摘录（如 `p.4 Pinout`、`p.11 Typical Application`）、外围计算与注意事项；严禁凭记忆编造引脚号或参数。
- **知识反哺**：
  - 手册核验出官网缺失的关键指标（如噪声/压差/使能阈值）或单料暗坑 → 调 `record_datasheet_fact(lcsc_id, param_name, value_text, page_ref, quote, caveat?)` 留档；
  - 跨器件通用禁忌或工程规范写入 `design.md`，交由 S4 终审或主会话验收后统一沉淀经验卡（选型阶段不直接写通用经验库）。
- 详细 YAML 格式、位号与分步 `submit_artifact` 规则见规范卡 `yaml-contracts`。
