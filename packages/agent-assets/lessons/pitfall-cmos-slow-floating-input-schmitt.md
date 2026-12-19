---
lesson_id: pitfall-cmos-slow-floating-input-schmitt
kind: pitfall
title: "CMOS 慢边沿、高阻空窗和施密特输入"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["cmos", "slow-input", "floating-input", "schmitt", "rc"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["CMOS_RC_IN", "RC_SCHMITT_IN"]
---

# CMOS 慢边沿、高阻空窗和施密特输入

## 适用场景
普通逻辑输入由 RC、开漏、可三态驱动器或异步上电电源域驱动。

## 坑点与根因
阈值区停留过久可产生直通电流，地弹可造成重复翻转。高阻期间仅靠寄生电容保持逻辑电平会受漏电和干扰影响。

## 正确做法
分别核上升、下降时间及手册规定的测量区间和单位。单轨被动上拉从 V1 到 V2（V1 < V2 < VPU）耗时 RC·ln[(VPU−V1)/(VPU−V2)]，与同区间的手册限制比较。不能把 10–90% 时间直接当作 ns/V。

检查复位、热插拔、换向、休眠和掉电状态。近似恒定漏电下，Cmin·ΔVallow/Ileak,max 只估算漂移时间，不能覆盖串扰。提供确定默认态，需滞回时核对真正的施密特输入、双阈值、反相和断电容限。未知输入类型或斜率时要求补证。

依据为 TI SCBA004E pp.2–6、9、12。
