---
lesson_id: pitfall-pmos-reverse-polarity-vgs
kind: pitfall
title: "PMOS 防反接/高边开关须核对源漏朝向与最大 |Vgs| 栅极钳位"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PMOS","MOSFET","防反接","Vgs","齐纳管","高边开关"]
lcsc_ids: []
mpn_patterns: ["AO3401*","SI2301*","AO3407*","AP2301*"]
catalog_codes: ["010510"]
net_patterns: ["VIN","VBAT","VBUS","PWR_IN","DC_IN"]
---

# PMOS 防反接/高边开关须核对源漏朝向与最大 |Vgs| 栅极钳位

## 适用场景
直流电源输入防反接保护（PMOS 低损替代防反二极管）或高压高边电源开关。

## 坑点与根因
1) 防反接 PMOS 源漏接反（按普通高边开关 S 接输入、D 接负载）时，反接电压会直接通过内部体二极管导通毫无保护作用；2) AO3401A / SI2301 等常见小封装 PMOS 栅源极限耐压仅 `±12V`（部分 `±20V`），若直接把栅极接地用于 12V~24V 输入，上电浪涌瞬间就会击穿栅氧层短路。

## 正确做法
PMOS 防反接必须让 **D 极接电源输入、S 极接后级负载**（正常工作时体二极管先正向导通抬高 S，随后 `Vgs < -Vth` 沟道完全导通短路体二极管）；输入电压可能超过 `0.7 × |Vgs_max|`（如 ≥12V）时，必须在 **G-S 之间并联齐纳二极管（如 10V~12V `BZT52C12S`）** 并串联 `10kΩ~100kΩ` 限流电阻到地。
