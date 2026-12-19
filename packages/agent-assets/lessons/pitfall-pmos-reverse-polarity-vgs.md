---
lesson_id: pitfall-pmos-reverse-polarity-vgs
kind: pitfall
title: "PMOS 防反接必须核对 D→S 体二极管、VGS 钳位与输出反灌关断"
stages: ["selection", "validate", "audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PMOS", "MOSFET", "防反接", "反灌", "VGS", "栅源齐纳", "体二极管", "高侧开关"]
lcsc_ids: []
mpn_patterns: ["AO3401*", "SI2301*", "AO3407*", "AP2301*", "ILRML6401*", "Si2323*"]
catalog_codes: ["010510"]
net_patterns: ["VIN", "VIN_*", "VBAT", "VBAT_*", "VBUS", "VBUS_*", "PWR_IN", "PWR_IN_*", "DC_IN", "DC_IN_*", "BATT_IN", "BATT_IN_*"]
---

# PMOS 防反接必须核对 D→S 体二极管、VGS 钳位与输出反灌关断

## 适用场景
电池输入、高侧电源开关和需要同时评估反接保护与输出高于输入反灌的 PMOS 方案。

## 坑点与根因

高侧 PMOS 防反接的预期连接是 `D→电源输入`、`S→负载`。体二极管方向为 `D→S`，正常装电池时先由体二极管供电，随后栅极拉低使沟道导通。电池反接时 D 为负、S 相对较高，体二极管反偏。若按普通高侧开关的习惯把 S 接输入、D 接负载，反接时体二极管会提供正向路径，防护失效。

输出高于输入时，`D→S` 体二极管对 S→D 反灌反偏。该结论只覆盖体二极管。PMOS 沟道导通时是双向低阻路径，门极下拉、Miller 耦合、控制器掉电状态或预充电路径都可能使输出电流回到输入。反接保护和反灌阻断必须分别给出证据。

直接把栅极接地会使 `|VGS|` 接近最大源极电压。现有经验卡中的 `0.7×|VGS|max` 可作为保守提醒，不能当作 TI 的通用阈值。应按 `VS_max`、门极电压范围、齐纳 `VZ_max`、动态电阻和下拉电阻计算。

## 正确做法

1. 在原理图审查中锁定 `D=输入、S=负载`，并在反接电压下检查体二极管反偏。SLVA139 p.2 的历史示例 PMOS 为 IRF ILRML6401 `85 mΩ @2.7 V`、Vishay Si2323 `68 mΩ @1.8 V`，只用于说明低压降量级，必须以当前器件曲线替换。
2. 正常导通压降和功耗按最坏角计算 `Vdrop=Iload_max·rDS(on)_max`、`P=Iload_max²·rDS(on)_max`。`rDS(on)` 必须对应实际 `VGS` 和温度。
3. 当 `VS_max` 可能接近或超过 `|VGS|max` 时，在 G-S 之间使用符合器件额定值的齐纳，并用下拉/串联电阻限制齐纳电流。审图上界为 `VZ_max+IZ_max·rZ_max≤|VGS|max`，缺少齐纳动态数据时返回 UNKNOWN。
4. 单独定义输出高于输入的测试。若 PMOS 关断证据充分，体二极管对 S→D 反偏。若沟道可能导通，按 `Ibackfeed=(Vout_max−Vin_min)/Rchannel_min` 与系统允许反灌电流比较。无 `Ioff`、门极状态或允许反灌限值时不得签发通过。
5. `SLVA139` 是 2003 年应用报告，没有理想二极管控制器的统一压降或反灌数值。控制器方案必须补充具体数据手册的反向电流、掉电行为、门极驱动范围和故障状态。

## 原图依据

- `SLVA139` PDF p.1–2（印刷 p.1–2），Figure 1–3 和 Table 1。对应图例 `w4d2_04_ti_slva139_reverse_polarity_protection_p01.png`、`p02.png`、`p03.png`。
- 体二极管方向、正常导通顺序和 `Vdrop=rDS(on)·ILOAD` 来自 p.2。输出高于输入时“体二极管反偏但沟道仍可能反灌”是由该拓扑的 D→S 方向和 MOSFET 沟道双向导电性质得到的系统级补强，需用实际门极状态与数据手册验证。
