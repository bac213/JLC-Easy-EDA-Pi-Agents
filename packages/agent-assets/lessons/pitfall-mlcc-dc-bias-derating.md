---
lesson_id: pitfall-mlcc-dc-bias-derating
kind: pitfall
title: "小封装高容值 X5R/X7R MLCC 直流偏置效应（有效容值腰斩）核查"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["MLCC","电容","DC偏置","耐压","降额","DC-DC","X5R","X7R"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: ["010201","011504"]
net_patterns: ["SW","BST","BOOT","VOUT","BUCK_OUT"]
---

# 小封装高容值 X5R/X7R MLCC 直流偏置效应（有效容值腰斩）核查

## 适用场景
DC-DC 降压/升压输入输出滤波电容、LDO 输出储能电容以及 12V/24V 总线去耦电容选型。

## 坑点与根因
二类铁电陶瓷介质（X5R/X7R/Y5V）在施加接近额定耐压的直流电压时会发生严重容值衰减：例如一颗 `0402 10uF 6.3V X5R` 电容在 5V 轨下有效容值可能跌到不足 `2uF`（缩水 >70%），直接导致 Buck 环路振荡、输出纹波飙升或负载瞬态掉电重启。

## 正确做法
1) 电源滤波 MLCC 额定耐压至少留 **≥ 2× 工作电压**余量（5V 轨选 ≥10V/16V，12V 轨选 ≥25V，24V 轨选 ≥50V）；2) `10uF / 22uF` 储能滤波优先用 `0603` / `0805` 封装而非硬塞 `0402`，必要时双颗并联补偿直流偏置衰减；精密定时/振荡/模拟滤波电路一律选用无偏置衰减的 **C0G / NP0** 介质。
