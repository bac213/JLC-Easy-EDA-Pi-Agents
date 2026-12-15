---
lesson_id: pitfall-esd-highspeed-cj
kind: pitfall
title: "USB 2.0 / 以太网 / HDMI 高速差分线严禁使用高结电容 TVS（需 Cj < 1~3pF）"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["ESD","TVS","结电容","Cj","USB","D+","D-","差分线","高速信号"]
lcsc_ids: []
mpn_patterns: ["SMBJ*","SMAJ*","SMF*","PESD5V0S*"]
catalog_codes: ["010525"]
net_patterns: ["USB_DP","USB_DM","USB_D+","USB_D-","DP","DM","ETH_TX+","ETH_TX-","ETH_RX+","ETH_RX-","HDMI*"]
---

# USB 2.0 / 以太网 / HDMI 高速差分线严禁使用高结电容 TVS（需 Cj < 1~3pF）

## 适用场景
USB 2.0（480Mbps）/ USB 3.x / 100M/1000M 以太网 / HDMI / MIPI 等高速差分数据线静电保护选型。

## 坑点与根因
把普通电源浪涌 TVS（如 `SMAJ5.0A` / `SMF5.0A`，结电容动辄 `200~1000pF`）或常规低速 ESD（`30~100pF`）直接挂在 USB `D+/D-` 或高速差分线上，相当于并联巨型低通滤波电容，高速边沿彻底圆化、眼图闭合，导致 USB 频繁掉线、无法枚举或降速。

## 正确做法
USB 2.0 `D+/D-` 必须选用低结电容专用高速 ESD 阵列（`Cj ≤ 1.5pF`，如 `USBLC6-2SC6` `C2827654` 仅 `0.8pF`，或 `SRV05-4` / `ESD5344`）；USB 3.x / HDMI 等 Gbps 级差分线需进一步要求 `Cj ≤ 0.3~0.5pF` 的穿通式封装阵列（如 `TPD4E05U06` / `ESD5344D`）。
