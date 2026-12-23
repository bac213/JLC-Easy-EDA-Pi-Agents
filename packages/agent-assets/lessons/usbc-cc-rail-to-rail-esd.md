---
lesson_id: usbc-cc-rail-to-rail-esd
kind: pitfall
title: "USB-C CC1/CC2 避免直连 VBUS 上拉型 5V ESD 阵列（如 SRV05-4）"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["USB-C","CC1","CC2","ESD","TVS","SRV05-4"]
lcsc_ids: []
mpn_patterns: ["SRV05-4*","USBLC6-4*"]
catalog_codes: []
net_patterns: ["CC1","CC2","USB_CC1","USB_CC2","TYPEC_CC1","TYPEC_CC2"]
---

# USB-C CC1/CC2 避免直连 VBUS 上拉型 5V ESD 阵列（如 SRV05-4）

## 适用场景
USB Type-C 接口 CC1/CC2 配置通道静电与浪涌保护（尤其兼容 3A/PD 充电头）

## 坑点与根因
SRV05-4 等 Pin5=VBUS 的 rail-to-rail 阵列在冷插拔 VBUS=0V 时，上导引管会将 CC 钳位在 ~0.6V 导致 3A/PD 充电头误判为 Ra 而拒发 5V；PD 9V~20V 或邻脚短路会直接击穿 5V 阵列。

## 正确做法
CC1/CC2 优先用独立对地单向/双向 TVS（无向上至 VBUS 导引管；PD 场景选 Vrwm>=20V 或专用端口保护 IC）；USB 2.0 D+/D- 用 USBLC6-2SC6；纯 5V 方案若复用 SRV05-4 须悬空 Pin5 并另配 VBUS 保护。
