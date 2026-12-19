---
lesson_id: guideline-ti-mixed-signal-grounding-and-power-filtering
kind: guideline
title: "TI 混合信号统一完整地平面、局部分区与模拟/数字电源隔离"
stages: ["selection", "validate", "audit", "pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["混合信号", "AGND", "DGND", "ADC", "DAC", "PLL", "去耦", "磁珠", "回流", "地平面"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["AGND", "AGND_*", "DGND", "DGND_*", "AVDD", "AVDD_*", "DVDD", "DVDD_*", "VDD_PLL", "VDD_PLL_*", "AVDD_PLL", "AVDD_PLL_*", "DVDD_PLL", "DVDD_PLL_*", "ADC_AVDD", "ADC_AVDD_*", "ADC_DVDD", "ADC_DVDD_*", "ADC_AGND", "ADC_AGND_*", "ADC_DGND", "ADC_DGND_*"]
---

# TI 混合信号统一完整地平面、局部分区与模拟/数字电源隔离

> 适用场景：ADC、DAC、PLL/CDC 和 MCU 混合信号 PCB 的 AGND/DGND、AVDD/DVDD、回流路径及电源滤波审图。

## 规则

1. AGND、DGND 是芯片内部功能名。默认把混合信号器件的两脚以最短路径接到同一低阻抗连续地平面。数据转换器属于模拟器件，若板上确实分出模拟、数字地平面，AGND/DGND 优先落在安静的模拟地平面，并在器件正下方就近汇接。
2. 低数字电流时，把模拟信号区和数字信号区分别摆放，保持 `VDig—本地去耦—DGND` 的瞬态回路最小。高数字电流含有显著 DC 或低频分量时，可让 AGND 接模拟区、DGND 接数字区，但必须核对 AGND-DGND 之间的噪声裕量。可选背靠背肖特基把两地直流/低频电压差限制在约 `0.3 V`，磁珠跨地虽可提供直流连接，却可能引入地环路。
3. 首选一个连续地平面，用信号摆放和布线纪律完成模拟/数字分区。数字线不得进入模拟区，模拟线不得进入数字区，参考平面上的过孔空洞不得切断高频回流。不要因为网络名带有 AGND 或 DGND 就自动挖槽。
4. 如果确实需要分割并且有信号跨越，先在唯一桥接点连接两平面，所有跨区线集中跨桥。只在电源端连接两平面会迫使回流绕大环并形成射频偶极。光耦、变压器或真正差分信号可以承担跨区传递。
5. 多 ADC/DAC 板把各转换器下方的 AGND/DGND 和两地平面实连接。数字电源先进入数字区，再经过磁珠、RC 或稳压供给模拟区。多卡系统优先使用连续背板地平面，连接器地针约占 `30%–40%`，机箱连接点按系统回流策略选择。
6. PLL/CDC 的模拟电源支路在电源轨串磁珠，磁珠直流阻抗接近 0，目标噪声频率的带载阻抗应大于 `50 Ω`，并满足直流额定电流。每个 VDD 引脚近端放约 `0.1 µF`，支路按噪声带宽组合 `4.7–47 µF`、`0.1 µF`、`0.01 µF`，空间允许时可按原图加 `0.001 µF`。实际选值需考虑 ESR、ESL、DC bias、源阻抗和磁珠阻抗曲线。
7. 多容值并联可以降低高频串联电感，不能凭电容标称值宣称没有反谐振峰。SCAA048 只给出 ESR/ESL 阻抗模型和示例滤波拓扑，没有通用阻尼电阻值。需要峰值约束时，应要求阻抗扫描或实测证据。

## 原图依据

- `SLYT499` PDF p.1–4（印刷 p.5–8），Figure 1–5。对应图例 `w4d2_10_ti_slyt499_mixed_signal_ground_p01.png` 至 `p04.png`。
- `SLYT512` PDF p.1–4（印刷 p.5–8），Figure 1–8。对应图例 `w4d2_08_ti_slyt512_bypass_cap_pdn_p01.png`、`p02.png`、`p03.png`、`p06.png`。
- `SCAA048` PDF p.2–6，Figure 1–2 和 Table 1。对应图例 `w4d2_02_ti_scaa048_highspeed_pcb_layout_p03.png` 至 `p06.png`。
