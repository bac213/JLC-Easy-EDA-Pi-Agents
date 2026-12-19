---
lesson_id: pitfall-halfbridge-bootstrap-refresh-charge
kind: pitfall
title: "半桥高侧自举电荷与刷新窗口"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["half-bridge", "bootstrap", "gate-driver", "buck", "uvlo"]
lcsc_ids: []
mpn_patterns: ["UCC27710*"]
catalog_codes: []
net_patterns: ["HB_BOOT_CAP", "HS_BOOT_CAP"]
---

# 半桥高侧自举电荷与刷新窗口

## 适用场景
HB–HS 或 BOOT–SW 之间由二极管或内部开关刷新的高侧浮动电源。

## 坑点与根因
固定标称 100 nF 或占空比不能保证高侧电压。轻载跳脉冲、长时间保持高侧或开关节点降不下来时，刷新窗口可能不足。

## 正确做法
以最坏初始浮压减去驱动欠压关断上限、所需栅压下限两者的较大值，再扣除瞬态裕量。若可用压降非正，增大电容无效。按最长无刷新区间合计各次栅电荷、驱动消耗和漏电，要求 Cboot,eff ≥ Qloss/ΔVallow。按直流偏压、温度和容差折减。

核最短有效刷新时间、充电路径电阻与二极管压降、恢复、反压和浪涌。检查首次启动与极端占空比，实测 HB 对 HS 的差分电压。内置电荷泵另按器件工作模式核验。

依据为 TI SLUA887A pp.2–7。
