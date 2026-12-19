---
lesson_id: pitfall-bidirectional-fet-off-state-blocking
kind: pitfall
title: "背靠背 MOSFET 的关断阻断和两端供电检查"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["fet", "mosfet", "back-to-back", "reverse-current", "power-mux", "efuse", "hot-swap"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 背靠背 MOSFET 的关断阻断和两端供电检查

## 适用场景
需要双向关断隔离的电源选择、热插拔和电池通路。

## 坑点与根因
单颗 MOSFET 留有体二极管通道。背靠背器件在导通时仍可能反灌，关断能力还受驱动参考及旁路影响。

## 正确做法
仅在要求关断时双向阻断的负载开关、电源切换或热插拔路径使用。逐个标出体二极管和栅源参考，分别画 A 高、B 高、两端上电和驱动失电四种状态。单管关断仍可能有体二极管通路。共源或共漏串联需确认二极管相反，并排查驱动供电、ESD 及检测分压形成的旁路。

逐管算 VGS 的开通余量、绝对额定值和掉电泄放。共漏时两源电位可不同。两管导通通常允许双向电流，若运行中仍须防反灌，核对检测阈值和关断延迟。再用最坏启动电流、VDS 与持续时间对照脉冲 SOA，检查线缆感性反冲和重复热负荷。缺失驱动或 SOA 证据时不放行。

依据为 TI SLVA948 图 7–8、13–14。器件例图的限流和斜率不跨型号套用。
