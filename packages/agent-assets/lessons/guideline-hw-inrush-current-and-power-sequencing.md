---
lesson_id: guideline-hw-inrush-current-and-power-sequencing
kind: guideline
title: "上电浪涌电流、压摆率与电源时序联合校核"
stages: ["orchestrator","selection","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["上电浪涌","Inrush","软启动","压摆率","负载开关","电源时序","Power-Good","复位"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["VIN","VOUT","POWER_GOOD","PG","RESET","EN"]
---

# 上电浪涌电流、压摆率与电源时序联合校核

## 适用场景

LDO、DC/DC、外部电源或集成负载开关给下游大电容、可插拔模块、USB负载、FPGA/处理器和分组电源供电的启动、热插拔和轨间切换。

## 坑点与根因

1. 电容越大，未受控压摆时 `IINRUSH=CLOAD·dV/dt`越大。大电容解决负载瞬态跌落的同时，可能让连接器、走线、限流器件或上游稳压器过流。
2. 把负载直接接到已稳定电源会把浪涌变成全系统电源跌落。TI实测 100 µF负载在无压摆控制时产生 6.88 A，3.3 V轨跌到约 960 mV。
3. 只比较典型上升时间会漏掉 CT未装、器件版本、负载电容和温度角。TPS22965 的 22 µF示例在 CT=0 pF时约 670 mA，超过 600 mA目标。
4. 软启动只能限制电压上升斜率，不能自动保证轨间依赖、Power-Good、复位释放和掉电放电顺序正确。

## 正确做法

1. **先算压摆率下限**：合并被切换负载的总有效 `CLOAD`，使用 `IINRUSH=CLOAD·ΔV/tr`，反算 `tr≥CLOAD·ΔV/IINRUSH,max`。TI 例中 `3.3 V、22 µF、600 mA`得到 `tr≥121 µs`。
2. **选择受控元件**：优先使用带软启动的稳压器、固定压摆率负载开关或可由 CT调节的负载开关。TPS22924 B/C/D示例上升时间为 96 µs、800 µs、9 ms，必须与目标浪涌和启动时间同时核对。
3. **验证三类实测量**：示波器同时记录开关输出电压、浪涌电流和上游轨电压。确认峰值低于电源/连接器/走线限值，且上游轨不触发 UVLO、Brownout或其他模块复位。
4. **逐轨设计时序**：明确每条轨的使能条件、Power-Good依赖、放电路径、复位保持时间和负载接入时刻。需要分组接入的电容负载使用独立负载开关，避免多个大电容同时挂到同一上游轨。
5. **把浪涌和负载瞬态一起验证**：降低 `CLOAD`可能改善浪涌，却可能削弱运行时负载阶跃余量。启动、热插拔、复位重启和最重负载切换都要覆盖。
6. **缺少压摆或电容证据时保持 UNKNOWN**：未提供 `CLOAD`、目标 `IINRUSH,max`、上升时间最小值或实测上游跌落时，不得用名义启动波形签发通过。

## 证据门槛

- 记录所有并联电容的有效值、ESR/ESL、负载接入电压和上游源阻抗。
- 保存最大浪涌峰值、`dV/dt`、轨压最低点、恢复时间和 Power-Good/RESET波形。
- 复核连接器、铜箔、保险丝、负载开关限流和上游稳压器的瞬态额定值。

## 来源

TI SLVA670A PDF pp.2-12，Figures 1-16。代表性实测包括 Figure 2/3 的 47 µF与22 µF、Figure 4 的无压摆 100 µF、Figure 10-12 的 CT压摆率、Figure 14/16 的 1.8 V系统轨跌落和受控恢复。
