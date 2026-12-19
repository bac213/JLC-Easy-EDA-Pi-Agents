---
lesson_id: pitfall-opamp-capacitive-load-isolation
kind: pitfall
title: "运放驱动容性负载须加隔离电阻并在电阻两侧测小信号阶跃"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["运放","容性负载","隔离电阻","过冲","噪声增益","相位裕度"]
lcsc_ids: []
mpn_patterns: ["OPA*","LMV358*","LM358*","LM324*","MCP600*","TLV90*","TL07*","NE5532*","AD8*"]
catalog_codes: []
net_patterns: ["OPAMP_OUT","AMP_OUT","BUF_OUT","DAC_OUT","ADC_DRV"]
---

# 运放驱动容性负载须加隔离电阻并在电阻两侧测小信号阶跃

## 适用场景

运放直接驱动 SAR-ADC 输入电容、长屏蔽电缆、参考电压大去耦电容或其他已知容性负载 `C_L` 的模拟前端与缓冲电路。

## 坑点与根因

运放开环输出电阻 `R_o` 与负载电容 `C_L` 在环路内引入附加极点 `f_p,L ≈ 1 / (2π R_o C_L)`，吃掉相位裕度引发振铃或自激振荡。在输出端串联隔离电阻 `R_iso`（反馈取在 `R_iso` 之前）可隔离容性负载，但 `R_iso·C_L` 同时会对负载端 `Vload` 形成低通滤波——若测试或仿真只看 `Vload`，或者加过大的输入阶跃触发压摆率限幅，都会把运放引脚 `Vopamp` 上真实的 25%–30%+ 边缘不稳定振铃完全掩盖掉。此外，反馈极点由**噪声增益 `NG = 1 + R2/R1 = 1/β`** 决定，而非反相信号增益的绝对值（反相增益 `-0.1` 的 `NG = 1.1`，几乎等同单位增益跟随器！）。

## 正确做法

1. **拓扑与极点核查**：先核偏置点、带载条件、器件最小稳定噪声增益 `NG`（去补偿运放须特别检查交越区最小 `NG`）和反馈取点；若反相输入寄生电容 `C_x = C_diff + C_cm,inv + C_stray` 与 `R1∥R2` 引入反馈极点 `f_p,fb = 1 / [2π(R1∥R2)C_x]` 接近 `2×f_BW`，可在反馈臂 `R2` 并联匹配电容 `C_c` 满足 `R1·C_x = R2·C_c`。
2. **双点小信号阶跃验证**：在合法直流工作点绕过输入慢滤波器直接注入小信号阶跃（如 `1 mV` 输入，避免进入压摆率限幅），**必须同时观测运放引脚 `Vopamp` 与负载端 `Vload`**；记录 `Vopamp` 过冲（二阶近似 `20%` 过冲 ≈ `45°` 相位裕度）、振铃周期和进入并保持在目标误差带内的建立时间。缺 `Vopamp` 波形仅测 `Vload` 时稳定性结论判 `UNKNOWN`。
3. **直流负载权衡**：有直流负载电流时须同步核查 `I_load · R_iso` 压降与带宽损失，必要时采用双反馈拓扑并重新做环路稳定分析。依据：TI `SLYT701` (Bruce Trump) p.16–22 Figs. 28–46、p.25 Figs. 53–55；TI `SLAA571A` p.2 Fig. 1。
