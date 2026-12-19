---
lesson_id: pitfall-hw-nominal-only-i2c-and-lc-f0-confusion
kind: pitfall
title: "I2C 上拉须验算最慢装配角而非名义值，带载 LC 截止频率切勿直接照抄谐振点 f0"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["I2C","上拉电阻","上升时间","最坏角","LC滤波","截止频率","SPICE","选型计算"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["SDA","SCL","I2C_*"]
---

# I2C 上拉须验算最慢装配角而非名义值，带载 LC 截止频率切勿直接照抄谐振点 f0

## 适用场景
I2C（尤其 Fast-mode 400 kHz）总线阻值选型与电源/模拟 LC 滤波器参数核算。

## 坑点与根因
1. **只算名义角漏掉最慢角越限**：按 `t_r(30%→70%) ≈ 0.8473 · R_eq · C_b` 计算，本机 `circuit_sim-46` 实测 `3.3 kΩ` 上拉在 `100 pF` 名义角上升时间 `279.6 ns < 300 ns` 看似合格，但在电阻 `+1%` 与总线寄生电容 `120 pF` 的最慢装配角下飙至 **`338.9 ns`**，直接超 Fast-mode 上限 `-38.9 ns`！
2. **忘记合并多颗并联上拉**：多个模块/传感器自带板上 `10 kΩ / 4.7 kΩ` 上拉并联后等效 `R_eq` 过小，导致最弱开漏器件灌电流超限、`V_OL` 抬高无法判零。
3. **带载 LC 拿 `f0` 当 `-3 dB` 截止频率**：在带载 `R_L` 阻尼下，真实半功率点可明显偏离 `f0 = 1/(2π√LC)`（例如 `10 µH / 1 µF / 2 Ω` 时 `f0 = 50.33 kHz` 而真 `-3 dB` 为 `44.47 kHz`，差 `5.86 kHz`）。

## 正确做法
1. 统计全总线全部实装并联上拉得 `R_eq`，连同走线+引脚+连接器容值上限 `C_b_max` 与电阻上限 `R_max` 核算最慢角 `R_p,max = t_r,max / (0.8473 · C_b_max)`，并用最弱器件 `I_OL` 核算最快角 `R_p,min = (V_pu,max − V_OL,max) / I_OL`。
2. 缺乏 `C_b` 上界时显式标 `UNKNOWN` 并建议留余量阻值（如 400 kHz 中等负载优先评估 `2.2 kΩ–2.7 kΩ` 并核查灌电流）。
3. LC 滤波器必须按含源/负载阻抗的真实传递函数求解 `-3 dB` 交点与谐振峰，并计入 MLCC 直流偏压容值衰减。
