---
lesson_id: pitfall-sar-adc-charge-bucket-settling
kind: pitfall
title: "SAR 采样电荷桶要同时满足采集建立时间与输入滤波要求"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["SAR-ADC","ADS8568","采集时间","电荷重分配","kickback","前端RC"]
lcsc_ids: []
mpn_patterns: ["ADS85*","ADS7*","ADS8*","MCP320*","AD7*","LTC23*"]
catalog_codes: []
net_patterns: ["ADC_IN","AIN","AIN0","AIN1","CONVST","BUSY"]
---

# SAR 采样电荷桶要同时满足采集建立时间与输入滤波要求

## 适用场景

开关电容输入 SAR ADC，重点是无缓冲源或运放经串联电阻 `R_FLT` 接 ADC 脚对地电荷桶电容 `C_FLT` 的一级 RC 前端网络。需按料号、量程和物理引脚核实内部采样电容 `C_SH` 与实际采集窗口 `t_acq`。

## 坑点与根因

采样开关闭合瞬间，外部 `C_FLT` 向内部 `C_SH` 快速重分配电荷以抑制 kickback 电压缺口 `e0 = |Vin - V_SH0| / (1 + α)`（其中 `α = C_FLT / C_SH`）。但增大 `C_FLT` 虽然减小初始缺口，却同步拉长了源端补充电荷的恢复时间常数 `τ = (R_S + R_FLT)(C_FLT + C_SH)`。只看连续域模拟截止频率 `f_-3dB` 极易漏报采集窗末端的 1/2 LSB 建立失败，实测 THD 会暴跌 25 dB 以上。

## 正确做法

1. **同时核采集建立与连续滤波**：取位数 `N`、源阻 `R_S`、串联阻 `R_FLT`、有效 `C_FLT`、该量程 `C_SH` 和最长转换时间 `t_conv`。按 `t_acq = 1/f_sar - t_conv` 计算可用采集时间，计算 `α = C_FLT / C_SH`、`k3 = ln(2^(N+1) / (1 + α))`、`τ = (R_S + R_FLT)(C_FLT + C_SH)`，要求全容差角满足 `t_acq >= k3 * τ` 且 `t_acq >= t_acq,device_min`（扫 `C_FLT` 容差时还需检查非单调驻点 `C_FLT + C_SH = 2^(N+1)·C_SH / e`）。连续域截止频率单独用 `f_-3dB = 1 / [2π(R_S + R_FLT)C_FLT]` 核对。
2. **典型复算标尺（TI SLAA571A）**：16 位、10 kSPS、`t_conv = 1.7 µs`（可用 `t_acq = 98.3 µs`）、`R_S = 0`、`R_FLT = 10 kΩ`、`C_SH = 20 pF` 下，若取 `C_FLT = 22 nF` 需 `k3·τ = 1052.45 µs`（FAIL，实测 THD 仅 `-70.97 dBc`）；缩小至 `C_FLT = 820 pF` 后仅需 `67.585 µs`（PASS，实测 THD 跃升至 `-96.88 dBc`，改善 `+25.91 dB`）。
3. **带运放驱动与未知项**：若有前置运放，`R_FLT` 必须同时兼作运放隔离电阻并核查运放引脚端小信号稳定性；两级梯形 RC 不可套用单极点近似；缺 `C_SH`、量程或转换时序时显式报 `UNKNOWN`。依据：TI `SLAA571A` pp.2–5 Figs. 1–4、式 (1)–(12)，p.7 Tables 1–3。
