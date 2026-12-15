---
lesson_id: pitfall-i2c-pullup-open-drain
kind: pitfall
title: "I2C 总线（SDA/SCL）开漏上拉电阻与多模块重复上拉核查"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["I2C","SDA","SCL","上拉电阻","开漏","电平域"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["I2C_SDA","I2C_SCL","I2C1_SDA","I2C1_SCL","I2C2_SDA","I2C2_SCL","SDA","SCL"]
---

# I2C 总线（SDA/SCL）开漏上拉电阻与多模块重复上拉核查

## 适用场景
MCU 与传感器、EEPROM、OLED、PMIC 等通过 I2C/SMBus 通信的接口电路。

## 坑点与根因
忘记给开漏的 SDA/SCL 外接上拉电阻会导致总线始终拉不回高电平、通信彻底失败；反之若在每个 I2C 子模块都重复放置 4.7kΩ 上拉，并联后等效上拉阻值过小（<1kΩ），从机灌电流不足会导致低电平 `VOL` 抬高、ACK 识别出错；跨电源域上拉（如 5V 上拉接 3.3V 不耐压 IO）会倒灌烧毁器件。

## 正确做法
同一条 I2C 总线全局仅保留**一组**上拉电阻（3.3V 常用 `4.7kΩ` 对应 100kHz、`2.2kΩ` 对应 400kHz），上拉至总线匹配的单一电源域；跨电源域必须加双 NMOS 或专用 I2C 电平转换器（如 PCA9306 / TXS0102）。
