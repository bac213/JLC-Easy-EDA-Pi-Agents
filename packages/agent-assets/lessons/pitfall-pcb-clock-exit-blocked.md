---
lesson_id: pitfall-pcb-clock-exit-blocked
kind: pitfall
title: "禁止为缩短低速阻容脚距而堵死时钟/高速引脚的同层直出走廊"
stages: ["pcb"]
severity: blocker
trust_level: verified
pinned: false
stale: false
tags: ["PCB","时钟","MCLK","XTAL","外引受阻","脚本降质","让位"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["MCLK","BCLK","LRCLK","SCLK","XTAL*","OSC*","HSE*","USB_DP","USB_DM","SPI_CLK"]
---

# 禁止为缩短低速阻容脚距而堵死时钟/高速引脚的同层直出走廊

## 适用场景
MCU、音频 Codec、ADC/DAC、以太网/USB PHY 等含高频时钟或高速串行口的局部外围布局。

## 坑点与根因
启发式摆件脚本以“总脚距最短”为目标时，常把紧邻时钟脚的低速电容/上拉电阻贴死在主件边沿，直接封死 `MCLK / SCLK / XTAL` 引脚的同层直出通道，迫使时钟线在密脚区打过孔换层或大角度折返，引入额外寄生电感、回流不连续与串扰风险。

## 正确做法
在局部检查时优先核对 `degradations` 中的 `clock_exit_blocked` 与 `routes_summary.blocked_items`：凡时钟、差分或 `protected_exits` 出口受阻，立即用 `eda_pcb_trial_edit` 将挡道低速外围向外侧微移或与相邻件互换，并用 `eda_pcb_constraints` 将关键出口登记为 `protected_exits`，确保关键信号直出零遮挡。
