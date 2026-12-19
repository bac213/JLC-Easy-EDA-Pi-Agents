---
lesson_id: guideline-st-an2867-crystal-gain-drive-layout
kind: guideline
title: "Pierce 晶振须联立负载电容、增益裕量、驱动功率与局部护环（ST AN2867 Rev 25）"
stages: ["selection","validate","pcb","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["晶振","HSE","LSE","OSC_IN","OSC_OUT","负阻","增益裕量","驱动量","护环","AN2867"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["OSC_IN","OSC_OUT","OSC32_IN","OSC32_OUT","HSE_IN","HSE_OUT","LSE_IN","LSE_OUT","XTAL_IN","XTAL_OUT"]
---

# Pierce 晶振须联立负载电容、增益裕量、驱动功率与局部护环

> 来源依据：STMicroelectronics `AN2867 Rev 25` (*Guidelines for oscillator design on STM8AF/AL/S and STM32 MCUs/MPUs*, Oct 2026) p12–p19、p46–p51 原图审计。

## 适用场景
MCU 外部基波 Pierce 结构 HSE / LSE 晶体或陶瓷谐振器的选型、起振裕量核算与 PCB 局部护环布局。

## 可验算规则
- **完整负载公式**：`CL = (CL1 × CL2) / (CL1 + CL2) + Cs`；仅在 `CL1 = CL2` 时可用近似 `CL1 = CL2 ≈ 2 × (CL − Cs)`（`Cs ≈ 3~5 pF` 仅为项目初值，冻结前须以实测频偏迭代）。
- **起振增益裕量**：数据表给 `gm` 时，计算 `gmcrit = 4 × ESR × (2πF)^2 × (C0 + CL)^2`，验收 **`gain_margin = gm / gmcrit ≥ 5`**；若数据表给 `Gm_crit_max`，验收 **`gmcrit < Gm_crit_max`**。
- **负阻实测安全因子**：串联测试电阻 `RADD` 测停振边界，`Sf = (RADD + ESR) / ESR`，要求 **HSE `Sf ≥ 5`、LSE `Sf ≥ 3`**。
- **驱动功率与限流电阻**：`DL = ESR × IQ_RMS²`（`ESR = Rm × (1 + C0/CL)²`）。若 `DL > DL_crystal`，取 `RExt ≈ 1 / (2πF · CL2)` 初值串联在 `OSC_OUT` 侧，并**必须用 `ESR + RExt` 重算 `gmcrit`** 确认仍满足起振裕量！
- **AN2867 校验样例**：`F=8 MHz, C0=7 pF, CL=10 pF, ESR=80 Ω → gmcrit ≈ 0.23 mA/V`（`gm=25 mA/V` 时裕量 `≈ 107`）；`F=8 MHz, CL2=15 pF → RExt ≈ 1326 Ω`。
- **PCB 布局清单**：晶体紧贴 MCU、`OSC_IN/OSC_OUT` 短且对称、`CL1/CL2` 对称紧贴、护环通过过孔接**最近 MCU 地**、护环正下方保完整本地地平面、高频/大电流线与测试点远离振荡区；**金属晶体外壳不接振荡器局部地**。

## 适用边界
- `LSE` 驱动档位、`gm`、`Gm_crit_max` 及 `12.5 pF` 晶体兼容性随具体 MCU 系列而变；`32.768 kHz` 设计通常不放 `RExt`，除非具体器件分析要求。
- 护环净距与地孔节距属板级/项目规则配置，AN2867 未规定固定毫米阈值。
