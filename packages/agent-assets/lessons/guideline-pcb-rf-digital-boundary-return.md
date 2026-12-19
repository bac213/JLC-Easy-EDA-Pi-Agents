---
lesson_id: guideline-pcb-rf-digital-boundary-return
kind: guideline
title: "RF 与屏幕、MCU 共板的保护盒端口和连续回流"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["rf", "digital", "bpf", "sdr", "mcu", "lcd", "spi", "adc", "return-path"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# RF 与屏幕、MCU 共板的保护盒端口和连续回流

适用于 RF、ADC 或精密模拟区与屏幕、MCU、数字总线同板。先标出敏感节点、真实边沿和回流区，再划模块边界。保护盒是分区约束，不能按 AGND/DGND 名称直接切割地。

1. 逐层将盒体按半线宽、净距、过孔外径和指定隔离裕量扩张。屏幕时钟、排线和 MCU 总线避开滤波器、输入输出和模拟腹地，也查相邻层投影。仅授权网络可按指定层和方向到达自己的边界口，盒内由局部工单继续连接，禁止借口穿盒。
2. 沿每段核最近参考层，检查地缝、反焊盘串、孤岛与窄颈。跨层且两参考为同一地网时，就近提供回流过孔。不同参考网须单独证明回流方式，真正隔离边界不得擅自跨接。参考缺失时优先改线或重新分区。
3. 记录冲突层、坐标、网、参考面和被堵出口。若绕行后超时序或无连续参考走廊，退回 Macro 调整通道或端口。几何通过后仍需核串扰、辐射与接收机底噪。

依据为 TI SLYT499、SLYT512 和 ADI《What Are the Basic Guidelines for Layout Design of Mixed-Signal PCBs?》图 4–5。保护盒权限为项目约束。
