---
lesson_id: pitfall-dcdc-inductor-isat-bootstrap
kind: pitfall
title: "Buck/Boost DC-DC 电感必须按饱和电流 Isat 留余量，SW 节点忌接大电容"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["DC-DC","Buck","电感","Isat","SW","BST","自举电容","开关电源"]
lcsc_ids: []
mpn_patterns: ["TPS543*","TPS562*","MP1584*","MP2359*","SY8089*","LM2596*","XL4015*","RY8310*"]
catalog_codes: ["011504","010324","010305"]
net_patterns: ["SW","LX","PH","BST","BOOT"]
---

# Buck/Boost DC-DC 电感必须按饱和电流 Isat 留余量，SW 节点忌接大电容

## 适用场景
同步/非同步 Buck 降压、Boost 升压或升降压 DC-DC 功率级电感与外围器件选型。

## 坑点与根因
1) 只看电感的温升电流 `Irms` 忽略饱和电流 `Isat`（或错选叠层小电感），负载峰值电流超过 `Isat` 后磁芯饱和、感量骤降，导致电流尖峰失控烧毁开关管；2) 漏接或错接 `BST/BOOT` 自举电容（典型 `100nF`，须接在 `BST` 与 `SW` 之间而非对地！）导致上管无法完全开启、芯片发烫；3) 误把 `FB` 分压反馈电阻算错或挂到 `SW` 节点。

## 正确做法
电感 `Isat` 至少 ≥ `I_peak × 1.3`（其中 `I_peak = I_out_max + ΔI_L / 2`，优先选一体成型功率电感）；确认自举电容（通常 `100nF 16V~50V X7R`）连接在 `BST ↔ SW` 之间；反馈网络从输出电容正极引出，严格按手册公式 `Vout = Vref × (1 + Rtop / Rbot)` 复算并核对 `Vref` 数值。
