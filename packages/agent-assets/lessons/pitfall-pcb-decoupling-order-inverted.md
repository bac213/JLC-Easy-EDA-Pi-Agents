---
lesson_id: pitfall-pcb-decoupling-order-inverted
kind: pitfall
title: "同电源脚退耦须高频小容在内、大容量在外，且共享电源轨退耦绝不盲猜归属"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PCB","退耦电容","去耦","电源脚","共享电源轨","高频回流","内外序"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["AVDD","DVDD","VDD*","VCC*","A3V3","A5V","3V3","5V","VREF","VCOM"]
---

# 同电源脚退耦须高频小容在内、大容量在外，且共享电源轨退耦绝不盲猜归属

## 适用场景
IC 模拟供电（AVDD/A3V3）、数字核电（DVDD/VCORE）与参考源（VREF）的并联退耦电容群局部布局。

## 坑点与根因
1. 几何求解器不区分电容容值与自谐振频率（SRF），常把封装较大或序号靠前的 `4.7uF/10uF` 电容放在最贴近引脚的位置，把负责高频阻抗抑制的 `100nF/10nF` 挤到外圈，导致高频回流环路电感翻倍。
2. 在多颗 IC 共用 `3V3`/`5V` 的板子上，仅靠网表无法区分哪颗 `100nF` 属于哪颗 IC、或应贴在多 VDD 芯片的哪一个电源脚。

## 正确做法
1. 先确认 `.eda-agent/pcb-brief.yaml` 中该退耦电容的 `target_ic`、`target_pin` 与 `verified: true`（多 VDD 脚芯片必须明确指定 `target_pin`，绝不盲猜）；
2. 审查摆件结果时确保同脚小容值高频电容（`≤ 220nF`）位于最内圈、大容量（`≥ 1uF`）位于外圈，且同组地端朝同侧便于短过孔直下完整地平面。发现挤反时直接 `swap` 互换位置。
