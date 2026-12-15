---
lesson_id: pitfall-usbc-cc-pulldown-5k1
kind: pitfall
title: "USB-C Sink 端 CC1/CC2 必须各接独立 5.1kΩ±1% 下拉，严禁短接共用"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["USB-C","Type-C","CC1","CC2","5.1k","PD","供电"]
lcsc_ids: []
mpn_patterns: ["TYPE-C*","USB-C*"]
catalog_codes: []
net_patterns: ["CC1","CC2","USB_CC1","USB_CC2","TYPEC_CC1","TYPEC_CC2"]
---

# USB-C Sink 端 CC1/CC2 必须各接独立 5.1kΩ±1% 下拉，严禁短接共用

## 适用场景
USB Type-C 作为受电端（Sink / UFP）向 5V 或 PD 充电头请求供电的接口设计。

## 坑点与根因
把 CC1 和 CC2 短接后共用一颗 5.1kΩ 电阻对地，普通 USB-A 转 C 线看似能亮，但插在双 C 口 PD 充电器或带 E-Marker 的 5A 线上时，主机检测到 CC 与 VCONN 同时下拉为 Rd/Rd（视作 Audio Adapter 附件模式）直接拒绝输出 5V。

## 正确做法
CC1 与 CC2 必须各自串接一颗独立的 `5.1kΩ ±1%`（如 0402 基础库 `C25905`）电阻分别接地，绝不可在原理图上把 CC1 与 CC2 短接在一起。
