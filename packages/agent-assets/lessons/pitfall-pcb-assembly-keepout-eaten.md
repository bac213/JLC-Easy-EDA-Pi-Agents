---
lesson_id: pitfall-pcb-assembly-keepout-eaten
kind: pitfall
title: "连接器插拔侧、晶振与返修器件须显式登记装配留空，防止自动排布挤占可焊空间"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PCB","DFM","装配留空","连接器","USB","焊接","返修","禁布"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 连接器插拔侧、晶振与返修器件须显式登记装配留空，防止自动排布挤占可焊空间

## 适用场景
Type-C/排针/FPC 连接器周边、手焊/热风枪返修高频区、屏蔽罩边沿及大体积电感/电解电容附近。

## 坑点与根因
常规摆件引擎只按器件本体边界加最小公差（0.3 mm）防重叠，极易把 0402/0603 电阻电容紧贴在 USB 连接器外壳插口边或 QFN 焊盘外缘，导致插头干涉、烙铁头无法伸入返修、或波峰/回流焊产生阴影立碑。

## 正确做法
遇到连接器、按键、散热片或高大器件周边，务必通过 `eda_pcb_constraints`（`action: "upsert"`）为对应位号登记 `assembly_clearances`（`edges_mm: [上, 右, 下, 左]` mm，持久化于 `.eda-agent/pcb-constraints.yaml`）；装配留空区严禁其他器件本体侵入，但允许合规铜线按规则穿越。
