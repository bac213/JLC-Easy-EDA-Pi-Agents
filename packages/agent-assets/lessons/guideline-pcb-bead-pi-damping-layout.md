---
lesson_id: guideline-pcb-bead-pi-damping-layout
kind: guideline
title: "磁珠与 π 型电源滤波的两侧布局和峰化检查"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["ferrite", "bead", "pi-filter", "pdn", "damping", "rf", "adc", "analog-power"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 磁珠与 π 型电源滤波的两侧布局和峰化检查

仅在供电支路确有磁珠、π 型滤波或级联去耦时挂载。标出源侧、串联元件、负载侧与回流。磁珠放在供电进入低噪声区的边界，避免输入和输出铜皮长距离并行或交叠。负载侧高频去耦贴电源脚并就近闭合回路，源侧电容独立短回流。保持地连续，避免用细长共用地颈串起各级。

核电容偏压折减、ESR/ESL、焊盘与孔寄生、磁珠带直流偏置的复阻抗、压降及额定温升。将源阻抗、上下游电容和负载一起扫频，比较轻载、满载、休眠与器差，覆盖转换器基波和主要谐波。级联衰减不能直接按分贝相加。

若有峰化，给经验证的串阻电容阻尼支路留短回路和可调位置，另核瞬态压降和稳定性。缺带载模型或测试证据时标为待测，单点 100 MHz 阻抗不能签收。依据为 ADI AN-1368 的直流偏置、LC 谐振及阻尼章节。
