---
lesson_id: pitfall-rf-antenna-keepout-and-matching-parasitics
kind: pitfall
title: "天线匹配被测试支路、焊盘寄生和机壳失谐"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["rf", "antenna", "matching", "parasitics", "srf", "vna", "ota"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["RF_ANT", "ANT_FEED"]
---

# 天线匹配被测试支路、焊盘寄生和机壳失谐

## 适用场景
天线净空、调谐网络或整机结构变化后的复核。

## 坑点与根因
测试支路、空贴铜箔、实际地尺寸和邻近金属会改变匹配。裸板反射损耗无法证明装机后的辐射效率。

## 正确做法
在更换天线、叠层、匹配件或装入机壳后重新检查。比较实装与空贴两个版本，逐段列出匹配焊盘、过孔、测试座、同轴引出和未切断支路。空贴只消除元件本体。记录实际走线长度和回流路径，检查元件 Q、SRF 及工作频率附近的寄生模型。

在相同校准和去嵌参考面比较 S11、带宽和谐波，固定测试线走向，再验证整机效率与辐射方向图。较低反射也可能来自损耗。缺少最终机械状态、参考面或测量条件时保留未验证，不按裸板单点 S11 签收。

依据为 TI SWRA117D 测量章节、SWRA328 天线实测矩阵和 ST AN5457 Rev 3 匹配网络与寄生示例。
