---
lesson_id: pitfall-mcu-thermal-psi-jt-case-power
kind: pitfall
title: "用 MCU 顶面温度估算结温时误用 θJC"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["mcu", "thermal", "psi-jt", "theta-jc", "junction-temperature"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 用 MCU 顶面温度估算结温时误用 θJC

## 适用场景
根据封装顶面温度和芯片功耗估算 MCU 结温。

## 坑点与根因
将 θJC 乘整颗器件功耗混淆了规定热流路径与板上实际散热分流。

## 正确做法
顶面中心实测温度 Ttop 与目标封装的 ΨJT 可用于近似 Tj ≈ Ttop + ΨJT × Pdie。这里用芯片本身耗散的总功率，扣除送到外部负载的功率。记录工况、测温点、热电偶或热像仪误差、板铜、风速、机壳和相邻热源。

θJC 对应规定热流路径，不能把它乘总耗散再加到顶面读数。JEDEC θJA 也不能直接迁移到另一块多热源小板。核对最大负载与温度相关漏电，检查散热曲线与耗散曲线的交点、稳定性和额定余量。封装 ΨJT 缺失或测量边界不符时，保留未知并请求板级热验证。

依据为 TI SPRA953D §3 与 ST AN5036 Rev 9 pp.4–6、12–13、26–28。后者没有通用 ΨJT 数值。
