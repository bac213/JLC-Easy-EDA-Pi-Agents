---
lesson_id: pitfall-level-shifter-txs-lsf-oscillation-and-vref-bias
kind: pitfall
title: "TXS、TXB 和 LSF 的方向、驱动与偏置选型"
stages: ["selection"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["levelshift", "txs", "txb", "lsf", "one-shot", "vref-bias"]
lcsc_ids: []
mpn_patterns: ["TXS0101*", "TXS0102*", "TXS0104E*", "TXS0108E*", "TXB010*", "LSF010*", "LSF0204*"]
catalog_codes: []
net_patterns: []
---

# TXS、TXB 和 LSF 的方向、驱动与偏置选型

## 适用场景
有开漏应答、双向换向或跨电源域的逻辑接口。

## 坑点与根因
同为自动双向转换，TXS 的边沿加速、TXB 的弱缓冲与 LSF 的传输管对外接上拉和线容要求不同。不能按额定速率互换。

## 正确做法
逐线确认方向、三态窗口、电容和两域掉电顺序。TXB 优先用于推挽轻载，排除开漏线与及强上拉分压。TXS 按型号和高低态分别合计各轨内外上拉，核最弱灌流、远端 VOL、回波与单稳态脉宽。没有时序或负载边界时请求两端波形。

LSF010x 典型双向接法将 EN 与 VREF_B 同网，经 200 kΩ 上拉到高参考电源。按 SLVA675B 核高参考电源最低值与 VREF_A 最高值之差至少 0.8 V，数据上拉电源另计。LSF0204/0204D 内置偏置电阻，逐型号核独立使能的极性和默认态。不可把参考限流电阻当作数据上拉。

依据为 TI SCEA044 图 2–6、SLVA675B 图 1–5 及 FAQ、SCEA054A p.13。以当前完整料号手册为准。
