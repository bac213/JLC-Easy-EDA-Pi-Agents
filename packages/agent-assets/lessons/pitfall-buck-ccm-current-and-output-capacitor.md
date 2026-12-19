---
lesson_id: pitfall-buck-ccm-current-and-output-capacitor
kind: pitfall
title: "CCM Buck 功率级须同时核峰值限流、电感纹波、有效容值与卸载过冲"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["Buck","CCM","电感纹波","峰值限流","Cout","ESR","MLCC","卸载过冲"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: ["011504"]
net_patterns: ["SW","LX","PH","BUCK_SW","BUCK_OUT"]
---

# CCM Buck 功率级须同时核峰值限流、电感纹波、有效容值与卸载过冲

## 适用场景

集成开关的连续导通模式（CCM）降压 Buck 转换器功率级参数选型与原理图/审图核查（电感后取样 `VOUT → Rtop → FB → Rbot → GND`）。

## 坑点与根因

1. **平均负载 < 限流仍会在纹波峰顶触限**：开关峰值电流 `Ipk = Iout,req + ΔIL/2`，芯片能保证的最大平均输出电流是 `IMAXOUT = ILIM,min - ΔIL/2`。高输入电压 `Vin,max` 与低频角 `f_sw,min` 下 `ΔIL` 最大，若用典型限流 `ILIM,typ` 或误把效率 `η` 放进占空比分子（注意：TI `SLVA477C` 附录 p.7 式 (15) 错印为 `D = Vout·η / Vin,max`，与正文 p.2 式 (1) 冲突！），会低估 `ΔIL` 与 `Ipk` 造成限流漏报。
2. **稳态纹波通过却在负载突卸时过冲超标**：MLCC 在直流偏压与温度下的有效容值 `C_eff` 常跌至标称值的 20%–50%，且卸载过冲所需电容 `Cout,min,OS = (ΔIout)²·L / (2·Vout·VOS)` 随电感值 **L 增大而增大**（与稳态纹波的小 L 最坏角方向相反！）。

## 正确做法

1. **固定正文公式与双向最坏角**：严格按 TI `SLVA477C` 正文 p.2 式 (1)–(2) 计算 `D = Vout / (Vin,max · η)` 与 `ΔIL = (Vin,max - Vout)·D / (f_sw,min · L_eff)`（绝不误抄附录 p.7 式 (15)）；按 p.3 式 (3)–(4) 分别校验 `IMAXOUT = ILIM,min - ΔIL/2 >= Iout,req` 与 `Ipk = Iout,req + ΔIL/2` 低于电感饱和电流 `Isat`（并留裕量与核 RMS 温升电流）。缺保证 `ILIM,min` 仅有典型值时限流裕量判 `UNKNOWN`。
2. **有效容值同时核纹波与卸载过冲**：按 p.5 式 (12)–(14) 用直流偏压与温区下的真实 `C_eff`（X5R/X7R 或更佳）分别核查：小 L 角下的电容充放电纹波 `ΔV_C,pp = ΔIL / (8·f_sw,min·C_eff)` + `ΔV_ESR,pp = ESR·ΔIL`（两项峰峰值相位错开，直接相加为保守预算上界），以及大 L 角下的突卸过冲电容下界 `Cout,min,OS = (ΔIout)²·L_max / (2·Vout·VOS,allow)`；同时满足芯片内部/外部环路补偿的 `L×C` 范围，并确认 FB 分压电流 `Idiv >= 100·|IFB|`。
3. **典型回归标尺**：`12 V → 5 V`、`η = 0.90`、`f_sw,min = 500 kHz`、`Iout = 2 A`、`ILIM,min = 2.30 A`、`L = 10 µH` 时，正文式 (1) 得 `ΔIL = 0.648 A`、`Ipk = 2.324 A > 2.30 A`（限流 FAIL；而错用附录式 (15) 会误算成 `2.263 A` 漏报！）；若 `L = 12 µH` 卸载 `1 A` 限上冲 `50 mV`，需 `C_eff >= 24 µF`（标称 47 µF 偏压后仅剩 8 µF 时稳态纹波可过但卸载 FAIL）。依据：TI `SLVA477C` pp.2–7 Figs. 1-1、5-1，式 (1)–(14) 及 p.6 修订记录。
