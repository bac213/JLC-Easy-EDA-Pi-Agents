---
lesson_id: pitfall-ldo-ams1117-dropout-esr
kind: pitfall
title: "AMS1117/LM1117 高压差（1.1~1.3V）与输出电容稳定性禁忌"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["LDO","AMS1117","LM1117","压差","ESR","锂电池"]
lcsc_ids: ["C6186","C5120765"]
mpn_patterns: ["AMS1117*","LM1117*","LD1117*","CJ1117*"]
catalog_codes: ["011501"]
net_patterns: []
---

# AMS1117/LM1117 高压差（1.1~1.3V）与输出电容稳定性禁忌

## 适用场景
3.7V 单节锂电池转 3.3V、3.3V 转 2.5V/2.8V、电池低功耗待机供电或高纹波敏感模拟轨 LDO 选型。

## 坑点与根因
AMS1117/LM1117 为老式 NPN 达林顿架构，满载压差高达 `1.1V~1.3V` 且静态电流 `Iq ≈ 3~5mA`：锂电池（4.2V~3.3V）或 3.3V 输入时根本无法稳出 3.3V/2.8V，电池待机几天就会耗干；部分老版 1117 芯片输出端若只挂极低 ESR 的小 MLCC 容易环路振荡。

## 正确做法
压差受限或电池供电请换用现代 CMOS 低压差 LDO（如 `RT9013` / `ME6211` / `RT9078` / `XC6206`，压差 `150~300mV`、Iq 仅 `1~60uA`）；使用 1117（如 5V→3.3V 大电流场景）时确保输入电压至少高于输出 `1.5V`，输出配 `10uF~22uF` 电容并核对具体厂牌手册的 ESR 稳定区间。
