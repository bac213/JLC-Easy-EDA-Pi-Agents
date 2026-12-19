---
lesson_id: pitfall-ldo-ams1117-dropout-esr
kind: pitfall
title: "1117 系列稳压器的压差预算与输出电容稳定条件"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["ldo","AMS1117","LM1117","压差","ESR","锂电池"]
lcsc_ids: ["C6186","C5120765"]
mpn_patterns: ["AMS1117*","LM1117*","LD1117*","CJ1117*"]
catalog_codes: ["011501"]
net_patterns: []
---

# 1117 系列稳压器的压差预算与输出电容稳定条件

## 适用场景
3.7V 单节锂电池转 3.3V、3.3V 转 2.5V/2.8V、电池低功耗待机供电或高纹波敏感模拟轨 LDO 选型。

## 坑点与根因

相似的 1117 后缀不足以推断内部拓扑、保证压差、最小负载、静态电流或允许的电容 ESR。单节电池标称 3.7 V 不代表放电末端与脉冲负载下仍有足够压差。过低 ESR 的陶瓷电容在部分型号上可能不符合稳定条件。

## 正确做法

按厂牌、完整料号和版本取目标电流与温度下的保证值。检查最低输入扣除纹波、线损和瞬降后能否覆盖最高目标输出加保证压差，并独立核对推荐工作条件、最低负载、待机电流和最高输入时的热耗散。对实际输出电容按偏压、温度和容差折减，核对手册规定的容量和 ESR 窗口。缺少保证值时明确要求补证，不从另一家同名器件借值。

稳定性机理见 TI SLVA072 与 SLYT151。数值以具体稳压器数据表为准。
