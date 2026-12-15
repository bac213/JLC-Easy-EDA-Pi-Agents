---
lesson_id: pitfall-mcu-boot-nrst-decoupling
kind: pitfall
title: "MCU 最小系统（BOOT0 防悬空 / 每组 VDD 独立 100nF / NRST 滤波）核查"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["MCU","STM32","GD32","APM32","BOOT0","NRST","退耦电容"]
lcsc_ids: []
mpn_patterns: ["STM32*","GD32*","APM32*","CH32*","ESP32*"]
catalog_codes: ["013047"]
net_patterns: ["BOOT0","NRST","VDDA","VREF+"]
---

# MCU 最小系统（BOOT0 防悬空 / 每组 VDD 独立 100nF / NRST 滤波）核查

## 适用场景
STM32 / GD32 / APM32 / CH32 / ESP32 等单片机最小系统与复位启动电路设计。

## 坑点与根因
1) `BOOT0` 悬空时上电可能随机落入 System Bootloader 模式导致程序“时好时坏”；2) 多引脚 MCU 省掉部分 `VDD` / `VDDA` 退耦电容或把 `VDDA` 悬空会导致 ADC 严重漂移甚至无法起振；3) `NRST` 缺少滤波电容易受干扰误复位，或错接过大电容（如 10uF）导致 SWD/JTAG 调试器无法拉低复位烧录。

## 正确做法
`BOOT0` 必须经 `10kΩ` 电阻可靠下拉到地（需要串口 ISP 时再接按钮/跳帽拉高）；每一组 `VDD/VSS` 与 `VDDA/VSSA` 脚就近配一颗 `100nF`（0402 X7R）外加一颗 `4.7uF~10uF` 储能电容；STM32 系列 `NRST` 内置弱上拉，外部对地接 `100nF` 即可（严禁超过 1uF 影响 SWD 复位）。
