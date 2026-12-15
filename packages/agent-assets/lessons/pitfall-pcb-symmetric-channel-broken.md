---
lesson_id: pitfall-pcb-symmetric-channel-broken
kind: pitfall
title: "差分对与对称音频/ADC 支路的串阻与跨接电容必须保持并行对称通道"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PCB","差分","对称支路","串阻","并行通道","音频","I/Q","脚本降质"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["USB_DP","USB_DM","CAN_H","CAN_L","RS485_A","RS485_B","AIN_P","AIN_N","OUT_L","OUT_R"]
---

# 差分对与对称音频/ADC 支路的串阻与跨接电容必须保持并行对称通道

## 适用场景
差分信号端接/串阻（USB、CAN、RS485、差分 ADC/DAC）、音频左右声道对称滤波网络、I/Q 混频支路。

## 坑点与根因
逐件贪心排布只顾单根飞线最短，极易把一对对称电阻排成一横一竖、错位偏置或左右交叉，导致两根差分/对称线一长一短、跨接 RC 电容被挤出原位，共模抑制比（CMRR）与眼图裕量明显恶化。

## 正确做法
核对 `degradations` 中是否存在 `pair_channel_broken`（`unresolved` 非空）：保持成对支路同向并排、等距齐头、信号顺向穿行，禁止用拆散对称组来换取零星脚距收益；需要联动调整两颗对称件时，使用 `batch` 组合编辑一次性验证整组姿态。
