---
lesson_id: pitfall-uart-tx-rx-crossover-level
kind: pitfall
title: "UART 串口互联须核对 TX↔RX 交叉方向与 5V/3.3V 电平兼容"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["UART","串口","TX","RX","CH340","CP2102","电平转换"]
lcsc_ids: []
mpn_patterns: ["CH340*","CP210*","FT232*","PL2303*"]
catalog_codes: []
net_patterns: ["UART_TX","UART_RX","USART_TX","USART_RX","TXD","RXD","MCU_TX","MCU_RX"]
---

# UART 串口互联须核对 TX↔RX 交叉方向与 5V/3.3V 电平兼容

## 适用场景
MCU 与 USB 转串口桥接芯片（CH340 / CP2102 / FT232）、蓝牙/Wi-Fi 模组或外设串口直连。

## 坑点与根因
1) 原理图网名命名含糊（只写 `TX` / `RX` 未标主语），把 MCU 的 `TX` 误连到 CH340 的 `TXD` 导致无通信；2) CH340 接 5V 供电时其 `TXD` 输出为 5V 电平，若直接灌入 3.3V 且不耐 5V 的 MCU RX 脚，会通过 ESD 二极管向 3.3V 轨倒灌供电甚至击穿 IO（断电状态下尤为致命）。

## 正确做法
1) 串口网名优先显式标明方向或发送端（如 `MCU_TX_TO_USB_RX`），严格确认芯片 A 的 `TXD` 接芯片 B 的 `RXD`；2) 与 3.3V MCU 直连的 CH340 建议直接 3.3V 供电（`V3` 脚短接 `VCC`），若必须 5V 供电则在跨电压域处加电平转换或串联限流保护电阻（1kΩ）+ 核对 IO 5V-tolerant 规格。
