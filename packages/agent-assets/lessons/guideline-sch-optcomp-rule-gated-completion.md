---
lesson_id: guideline-sch-optcomp-rule-gated-completion
kind: guideline
title: "原理图缺件核查与补全建议必须规则先行、证据完备与人工确认"
stages: ["validate", "audit", "pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["原理图", "缺件核查", "规则先行", "共享电源轨", "人工确认", "DNP", "审图"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 原理图缺件核查与补全建议必须规则先行、证据完备与人工确认

## 适用场景

对 LDO、I2C、USB-C、MCU 电源/复位/启动、去耦、上拉、滤波和接口保护等电路执行原理图审图与缺件建议时，严格区分确定性硬规则核查、不确定项待审与人工确认写图边界。

## 1. 确定性规则先行，缺证据严禁猜 `PASS`

1. 只要 MPN、引脚语义、网络连接与数据手册条件齐全，以下电路必须按确定性规则与手册硬核查，严禁凭启发式或统计猜测覆盖结论：
   - LDO 输入/输出退耦电容、Buck 电感与输入输出电容、每组 `VDD/VDDA/VREF+/VCAP` 退耦；
   - `I2C` 开漏上拉、`USB-C` `CC1/CC2` 各自独立 `5.1 kΩ` 下拉、`BOOT/NRST` 默认状态与 TVS/ESD 接口保护。
2. 核查结果严格区分 `pass`、`fail`、`unknown`：缺少手册页码、器件版本、有效容值、网络归属或负载边界时必须报 `unknown` 并说明证据缺口，严禁把未知情况凑成假 `pass`。

## 2. 共享电源轨、匿名网络与 DNP 的审慎边界

1. 遇 DNP/预留兼容件、匿名网络（如 `$1Nxx`）、跨页共享电源轨上的去耦归属或多器件并存歧义时，不可武断判定归属或误报缺件/短路。
2. 仅当缺少关键外围器件的证据明确无误时才判 `fail`；存在归属或设计意图歧义时标记为待人工确认项，通过 `ask_user` 或审计报告提请工程师拍板。

## 3. 只读审查与人工确认闭环

1. 任何“增补/替换 BOM 器件”的缺件建议必须写清目标 IC 位号、待挂载网络、建议器件类型与手册/规则依据，交由工程师确认后回派上游选型（S2）修订 `circuit.yaml` 再重画。
2. S4 审图（`audit`）与 P4 终审（`pcb_review`）阶段严格遵守「不擅自增删 BOM、不替人改拓扑」红线，只读审查或仅做保拓扑版面整修。
