---
lesson_id: pitfall-i2c-pullup-open-drain
kind: pitfall
title: "I2C 总线（SDA/SCL）开漏上拉电阻与多模块重复上拉核查"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["I2C","SDA","SCL","上拉电阻","开漏","电平域","灌电流","上升时间"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["I2C_SDA","I2C_SCL","I2C1_SDA","I2C1_SCL","I2C2_SDA","I2C2_SCL","SDA","SCL"]
---

# I2C 总线（SDA/SCL）开漏上拉电阻与多模块重复上拉核查

## 适用场景
MCU 与传感器、EEPROM、OLED、PMIC 等通过 I2C/SMBus 通信的开漏接口电路。需按“导通段、SDA/SCL 线、装配变体（含 DNP 与复用开关）、上拉电源轨、最弱下拉器件”逐段核查。

## 坑点与根因
1. **缺上拉或错用推挽**：开漏器件只能拉低或释放，忘记外接上拉会导致总线无法拉回高电平；误配推挽驱动会与从机 ACK 发生电源到地短路冲突。
2. **多模块重复上拉耗尽灌电流**：同段每个模块都放 `4.7 kΩ` 上拉时，并联等效阻值 `Req = 1 / Σ(1/Ri)` 跌破 `Rp,min = (Vpu - VOL,max) / IOL,guaranteed`（例如 3.3 V / 0.4 V @ 3 mA 需 `Req >= 966.7 Ω`，5 只 4.7 kΩ 并联仅 `940 Ω` 导致灌流 `3.085 mA > 3 mA`），`VOL` 抬高引发 ACK 误判。
3. **只算名义值漏掉慢角超时与无解区**：仅按经验挑 `4.7 kΩ` 或名义 `Cb` 估算，在电阻正偏 + 电容上界角极易突破 `tr,max`；3.3 V Fast-mode 下若 `Cb` 达 `400 pF`，`Rp,max = 885.2 Ω < Rp,min = 966.7 Ω`，此时**不存在任何单个被动上拉电阻能同时满足低电平与上升沿约束**。跨电源域（如 5 V 上拉接 3.3 V 不耐压 IO）则会倒灌烧毁器件。

## 正确做法
1. **全角双边界校验（TI SLVA689A / SLVA704A）**：先合并同段同轨全部实装并联上拉得 `Req`，再对每条 SDA/SCL 核查：
   - **低电平下界（最弱下拉器件、高 Vpu / 低 Req 角）**：`Req >= (Vpu - VOL,max) / IOL,guaranteed`（`VOL` 与 `IOL` 须成对读取；`VCC <= 2 V` 分段按 `0.2·VCC @ 2 mA` 并检查 2.0 V 分界点）；
   - **上升沿上界（高 Req / 高 Cb 角）**：`tr = ln(7/3)·Req·Cb ≈ 0.8473·Req·Cb <= tr,max`（Standard `1000 ns / 400 pF`、Fast `300 ns / 400 pF`、Fast-mode Plus `120 ns / 550 pF`；缺 `Cb` 上界时上升沿判 `UNKNOWN`）。
2. **常见工程标尺与跨域隔离**：同一条 I2C 总线全局通常仅保留**一组**上拉（如 3.3 V Fast-mode 200 pF 窗口为 `0.967–1.770 kΩ`，可选 `1.5 kΩ ±1%`；100 kHz 短总线常用 `4.7 kΩ`，400 kHz 中短总线常用 `1.5–2.2 kΩ`）；若窗口闭合无被动解，须降寄生电容或换有源上拉/总线缓冲器；跨电源域必须使用双 NMOS 或专用 I2C 电平转换器（如 PCA9306 / TXS0102）并核掉电态隔离。依据：TI `SLVA689A` pp.2–5 Table 2-1、式 (1)–(8)，TI `SLVA704A` pp.2–6。
