---
lesson_id: pitfall-sn74cbt3253-lifecycle-and-rf-substitution
kind: pitfall
title: "SN74CBT3253 供货状态与射频替代料核验"
stages: ["selection"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["sn74cbt3253", "rf", "bpf", "mux", "nrnd"]
lcsc_ids: []
mpn_patterns: ["SN74CBT3253", "SN74CBT3253D*", "SN74CBT3253PW*", "SN74CBT3253RGY*"]
catalog_codes: []
net_patterns: []
---

# SN74CBT3253 供货状态与射频替代料核验

## 适用场景
为新板选择 SN74CBT3253 或给存量板找兼容替代。

## 坑点与根因
生命周期与功能兼容是两项检查。总线开关标称带宽和关断端口电容均不能证明跨端隔离。

## 正确做法
对新设计先查 TI 产品页、目标订货后缀和实际供货。该型号在本轮核对时标为 NRND。既有板保留原 BOM 基线，替换需经独立确认。NRND 不等于已停产。

逐项核对引脚、封装、独立使能真值表、掉电行为、逻辑门限、模拟信号范围和偏置。工作频带内另比较导通电阻随信号变化、关断与通道间隔离、寄生、电源耦合和失真。没有隔离曲线时要求台架对照。近似型号、同封装或相同小信号带宽都不足以批准替代。

依据为 TI 产品页 https://www.ti.com/product/SN74CBT3253 及 SCDS018O。生命周期以选型当日为准。
