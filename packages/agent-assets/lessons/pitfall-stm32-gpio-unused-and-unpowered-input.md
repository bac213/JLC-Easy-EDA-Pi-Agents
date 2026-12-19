---
lesson_id: pitfall-stm32-gpio-unused-and-unpowered-input
kind: pitfall
title: "STM32 闲置输入、FT 模式和断电倒灌"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["stm32", "mcu", "gpio", "floating-input", "backpower", "low-power"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["MCU_GPIO_UNUSED_*", "GPIO_UNUSED_*", "GPIO_5V_IN"]
---

# STM32 闲置输入、FT 模式和断电倒灌

## 适用场景
STM32 未用脚、5 V 输入与异步上电外设。

## 坑点与根因
浮空的数字输入可能反复翻转。FT 能力受供电状态及模拟开关配置限制，外部上拉可能向未上电的芯片注入电流。

## 正确做法
逐脚对照复位、运行、低功耗和本域断电时的配置与外部驱动。排除启动绑带、调试、唤醒、晶振和外设占用后，真正未用且器件允许的脚可设模拟模式关闭数字输入。需要固定电平的脚按复位期和休眠期上拉、下拉保持能力设计，避免与外部推挽冲突。

FT 标记不能独立证明模拟功能启用或 MCU 掉电时仍耐受 5 V。按目标型号的引脚类别、供电组合、允许输入电压、每脚及合计注入限值检查外部上拉和先上电的外设。规定零注入时不能靠串阻宣称合规。缺配置或时序则要求补证。

依据为 ST AN4899 Rev 4，输入结构和电压限制见 pp.11–20，泄漏路径见图 15–16，低功耗配置见 p.29。
