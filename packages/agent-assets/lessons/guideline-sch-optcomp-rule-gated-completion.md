---
lesson_id: guideline-sch-optcomp-rule-gated-completion
kind: guideline
title: "原理图缺件补全必须规则先行、受控遮罩与人工确认"
stages: ["planning", "validate", "audit", "pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["OptComp", "原理图", "缺件补全", "GNN", "受控遮罩", "共享电源轨", "人工确认", "sch.intent/2"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 原理图缺件补全必须规则先行、受控遮罩与人工确认

## 适用场景

对 LDO、I2C、USB-C、STM32 VCAP、去耦、上拉、滤波和接口保护等器件做原理图审图与长尾缺件建议时，要求确定性规则、OptComp GNN 和写图契约各自承担清晰职责。

## 规则先行

1. 只要 MPN、引脚语义、网络连接和适用数据手册条件齐全，LDO 输入/输出电容、I2C 上拉、USB-C CC1/CC2 各自 `5.1 kΩ`、STM32 VCAP、每组 VDD/VDDA/VREF+ 去耦、BOOT0/NRST、Buck 外围和 TVS/ESD 保护必须由确定性规则检查。GNN 不得覆盖这些结论。
2. 规则结果使用 `pass`、`fail`、`unknown`。缺少页码、器件版本、有效电容、网络归属或注入电流数据时返回 `unknown`，不能让模型把未知变成通过。
3. `fail` 时阻断 GNN 的替代修复。`unknown` 时最多生成带 `human_review_required=true` 的待审阅卡。

## 受控遮罩与模型边界

1. 训练前按 repo、结构指纹和 board hash 分组，所有同一板的 mask 保持在同一 split。遮罩输入不得包含被删器件的 ref、value、footprint、坐标或原始标签。
2. 只把完整性证据充分、owner pin、两端网络、value bucket 和局部几何均可解释的器件作为正例。DNP、装配选项、匿名网络、缺页、原理图/PCB 不匹配和可由多个合法器件解释的 pair 记为 `unknown` 并剔除。
3. 高扇出电源/地网必须按目标 IC 截取局部子图和 rail summary。共享电源轨的 owner 是集合时使用 listwise ranking，不能直接用 raw argmax。
4. OptComp 只做候选排序、器件角色、attach-net pair 和并联数量提示。它不签发电气 PASS、不修改 net、不自动写入工程文件。

## 发布门槛与闭环

- 以 board 聚合建议，precision 点估计至少 `0.90`，Wilson 95% 下界也至少 `0.90`，平均误报不超过 `0.2 条/板`。
- 温度校准只在隔离验证集拟合。低于阈值的建议静默，不能用简单板的高分掩盖匿名网、共享轨和多电源域分层结果。
- 建议对象必须包含 `target_ic_ref`、最多两个 canonical `attach_nets`、`suggested_kind`、校准后的 `confidence`、`rule_cross_check`、证据和 `human_review_required=true`。
- 工程师确认后才可转换为封闭 `sch.intent/2`，再通过 `validateSchIntentV2` 和 `verifySchematicPrimitivesMatch` 的 `MATCH`。`sch.review/2` 保持只读，不能触发器件或连线修改。

## 证据门槛

- 单独报告 rule holdout、匿名网络、共享电源轨、多电源域、原理图匹配和纯 PCB 的 precision、recall、coverage 与 FP/board。
- 现役 SubcircuitGPS 的角色/归属指标不能替代缺件建议精度。完整 NetTAG 迁移在缺少跨模态对齐集时保持 WAIT，先验证独立 OptComp student。

## 来源

Deep-6.3 Stream 4 报告 `deep4_nettag_optcomp_gnn_63max.md`，基于 NetTAG `arXiv:2504.09260` 与 PCB Sch OptComp GNN `arXiv:2506.10577` 的原 PDF、HTML 和 PNG 图例复核。

