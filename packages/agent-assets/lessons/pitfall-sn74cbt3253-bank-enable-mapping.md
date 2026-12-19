---
lesson_id: pitfall-sn74cbt3253-bank-enable-mapping
kind: pitfall
title: "SN74CBT3253 双四选一的使能与八路通道映射"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["sn74cbt3253", "bpf", "rf", "mux", "bank-select", "oe"]
lcsc_ids: []
mpn_patterns: ["SN74CBT3253", "SN74CBT3253D*", "SN74CBT3253PW*", "SN74CBT3253RGY*"]
catalog_codes: []
net_patterns: []
---

# SN74CBT3253 双四选一的使能与八路通道映射

## 适用场景
用 SN74CBT3253 选通多路并行滤波器或模拟阵列。

## 坑点与根因
双 4:1 器件共用选择输入。OE 引脚数量不足以证明两组可独立使能。

## 正确做法
按 SCDS018O 第 1 页功能表，1OE 或 2OE 为高均断开两组。两者为低时，两组随 S1/S0 同时选择同号 B 端。若两端公共脚均分别并接、两只器件同序同控且八路全装，16 个控制字里 12 个全断、4 个各通两路。该接法不支持八路独选。

导出完整料号与修订、两端公共脚去向、各 B 脚到支路的映射、OE 上电默认值及 DNP 变体。对每个控制字核算可达支路集合。不同修订或实际逻辑与功能表有冲突时，请求厂家确认并测混合使能组合，保留未知，禁止靠布线或换料掩盖。低频通断不能代替工作带宽内的关断隔离测试。

依据为 TI SN74CBT3253 SCDS018O pp.1–2。
