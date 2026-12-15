---
lesson_id: pitfall-crystal-load-cap-formula
kind: pitfall
title: "无源晶振匹配电容须按 2×(CL - Cstray) 计算，切勿直接照搬 CL 值"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["晶振","无源晶振","负载电容","CL","HSE","LSE","起振"]
lcsc_ids: []
mpn_patterns: ["X3225*","X2016*","FC-135*","MC-146*"]
catalog_codes: ["010701","010703","010704"]
net_patterns: ["OSC_IN","OSC_OUT","XTAL_IN","XTAL_OUT","XTAL1","XTAL2","HSE_IN","HSE_OUT","LSE_IN","LSE_OUT"]
---

# 无源晶振匹配电容须按 2×(CL - Cstray) 计算，切勿直接照搬 CL 值

## 适用场景
MCU 外部高速时钟（8MHz/12MHz/25MHz HSE）或低速 RTC（32.768kHz LSE）无源晶振匹配电路。

## 坑点与根因
把手册标注的负载电容 `CL`（如 `12pF` 或 `18pF`）直接当作 `C1 = C2 = CL` 贴上板，由于两颗电容相对晶振为串联关系（等效 `C1/2 + Cstray`），实际负载电容严重偏小，导致频偏超标（USB/CAN/UART 波特率丢帧）甚至低温不起振；另外 32.768kHz 音叉晶振若误选大 `CL`（12.5pF）配高 `ESR` 芯片常在低驱动 MCU 上不起振。

## 正确做法
对称匹配电容按 `C1 = C2 ≈ 2 × (CL - Cstray)` 选取（一般 PCB + 引脚寄生电容 `Cstray ≈ 3~5pF`；例如 `CL=12pF` 选 `15pF~18pF`，`CL=18pF` 选 `22pF~27pF`，优先选 C0G/NP0 材质）；四脚无源晶振确认 2 脚和 4 脚外壳接地，切勿与四脚有源晶振（需接 VDD）混用封装脚位。
