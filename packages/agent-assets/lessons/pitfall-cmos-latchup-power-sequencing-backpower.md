---
lesson_id: pitfall-cmos-latchup-power-sequencing-backpower
kind: pitfall
title: "CMOS 闩锁、掉电 I/O 倒灌与超电源轨输入必须限流和受控上电"
stages: ["selection", "validate", "audit", "pcb"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["CMOS", "Latch-Up", "SCR", "ESD", "掉电", "I/O 倒灌", "电源时序", "钳位", "限流", "Guard Ring"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["GPIO", "GPIO_*", "I2C_SDA", "I2C_SCL", "SPI_MOSI", "SPI_MISO", "SPI_SCLK", "SPI_CS", "UART_RX", "UART_TX", "JTAG_TCK", "JTAG_TMS", "JTAG_TDI", "JTAG_TDO", "RESET_N", "RESET", "IRQ", "IRQ_*"]
---

# CMOS 闩锁、掉电 I/O 倒灌与超电源轨输入必须限流和受控上电

## 适用场景
CMOS/BiCMOS 器件的外部 GPIO、总线、复位和接口信号在上电、掉电、热插拔、ESD 或长线过冲期间可能高于 VCC 或低于 GND。

## 坑点与根因

CMOS 的 P 衬底、N 阱和源漏扩散形成寄生 NPN、PNP。两者组合成阳极接 VCC、阴极接 GND 的寄生 SCR，输入和输出都能向其栅极注入载流子。外部 I/O 在 VCC 未建立或已经掉电时仍被驱动，内部钳位结会把电流注入 VCC，形成掉电 I/O 倒灌。输入/输出超过电源轨、低于衬底、快速上电沿、ESD、器件过压击穿和长持续时间的线缆过冲都可能提高触发风险。

只看到器件有 ESD 二极管不能推出系统不会闩锁。ESD 的目标是吸收瞬态能量，闩锁是寄生 SCR 进入低阻并可能持续到电源断开。Guard ring 会降低寄生管增益，不能删除寄生结构。几 ns 反射脉冲通常短于寄生管约 `1 MHz` 的响应时间，米级线缆、外部接口和更长过冲仍需评估。

## 正确做法

1. 上电和掉电期间让外部驱动器三态、关闭或使用电源感知缓冲。任何外部 I/O 都按目标器件的 `IIN`、`Ioff`、注入电流和电源时序规格验算。
2. 外部输入串联限流电阻，SLYA014A 给出的常见范围是 `1 kΩ–10 kΩ`。与钳位器件和输入电容共同形成的低通会改变边沿和总线带宽，阻值需结合时序复核。
3. 以 `−0.3 V ≤ Vin ≤ VCC+0.3 V` 作为 SLYA014A p.20 的基础边界，温度升高时收紧边界。若接口干扰超出该范围，使用低压降外部钳位或多级保护，并把钳位回流引到正确的电源/地回路。
4. 供电支路可用串联电阻限制潜在 SCR 电流，目标是低于保持电流以便触发条件消失后自动关断。电阻功耗和压降必须纳入正常工作预算。
5. 对模拟或高阻输入，TL7726 示例把负向输入限制在约 `−0.2 V` 以上、正向输入限制在比 Vref 高约 `0.2 V` 以内，工作区输入电流小于 `1 µA`。该值是 TL7726 示例，不是所有 CMOS 输入的通用保证。

## 原图依据

- `SLYA014A` PDF p.3–7（印刷 p.3–7），Figure 1–4。对应图例 `w4d2_06_ti_slya014a_pcb_reduced_emi_p03.png`、`p06.png`、`p07.png`。
- `SLYA014A` PDF p.15、17、20–22、24–25（印刷同页），Figure 12–13、17–19、21，以及式（6）–（8）。对应图例 `w4d2_06_ti_slya014a_pcb_reduced_emi_p20.png`。
- p.24 的简化例子为 `VCC=3.3 V`、`Zo=30 Ω`、`Vf≈0.7 V`，钳位电流约 `80 mA`。p.25 说明 `100 ns`、占空比小于 `10%` 的脉冲与 `3 mA/10 µs` 试验之间的相关性边界。
