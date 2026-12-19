---
lesson_id: guideline-ti-szza009-emi-return-loop
kind: guideline
title: "时钟与 MCU EMI 先审高频回流环路，再审公共阻抗与板级分区（TI SZZA009）"
stages: ["pcb","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["EMI","EMC","差模","共模","地回流","微地","晶振区","磁珠","时钟","Layout指南"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["OSC_IN","OSC_OUT","OSC32_IN","OSC32_OUT","HSE_IN","HSE_OUT","LSE_IN","LSE_OUT","MCLK","BCLK","SCLK","SYSCLK"]
---

# 时钟与 MCU EMI 先审高频回流环路，再审公共阻抗与板级分区

> 来源依据：Texas Instruments `SZZA009` (*PCB Design Guidelines For Reduced EMI*) Figure 2–10、Figure 12–13 原图审计。

## 适用场景
MCU、晶振、时钟树、稳压器、外部连接器及 2 层 / 低层数 PCB 的 EMI 抑制与回流布局审查。

## 可验算规则
- **2 层板高频电源/地走线**：IC 到电源源头的高频供电与地走线长宽比 `L/W ≤ 3:1`，尽量上下层重叠成对减小环路面积。
- **MCU 局部微地（Micro-Ground）**：在无完整整层地平面的 2 层板上，MCU 下方微地向封装轮廓外扩约 `1/4 inch`（~6.35 mm），将旁路电容、晶振电容与 MCU 地脚统一接入该低阻抗区域。
- **磁珠与 PI 滤波**：高频隔离磁珠**只串 `+V` 电源轨，严禁串联在 GND 地回路中**；典型 PI 退耦为磁珠内侧 `0.1 µF / 0.01 µF` + 外侧 `1000 pF`。
- **外部电缆回流比**：最低 `1 地 : 9 信号`，高速 `1 地 : 5 信号`，线长 `> 1 foot` 时 `1 地 : 4 信号`，最优 `1:1`；外部 I/O 滤波电容地端以宽短路径直连接口屏蔽地。
- **天线长度与端接警戒**：走线长度超 `λ/10`（FCC 语境）、`λ/20–λ/30`（严苛标准）或 2 层板约 `λ/50` 时须评估传输线效应与辐射；出现振铃或长线时优先评估驱动端串联阻尼电阻（典型 `22–33 Ω` 起步）。
- **警惕边沿谐波**：绝不可因基频 `< 50 kHz` 就误判“免 EMI”，快速上升沿（ns 级）的高次谐波才是真实辐射源。

## 适用边界
- `SZZA009`（1999）面向低层数/无屏蔽板做规则初筛，4/6 层高速板叠层参考 `AN4488 Fig. 21–22` 与 `SPRAAR7J`，不能替代具体接口阻抗与暗室实测。
