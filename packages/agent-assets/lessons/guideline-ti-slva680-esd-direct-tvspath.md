---
lesson_id: guideline-ti-slva680-esd-direct-tvspath
kind: guideline
title: "ESD 接口到 TVS 必须直通零分叉，L_stub 与 TVS 地电感决定过冲（TI SLVA680）"
stages: ["selection","pcb","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["ESD","TVS","L_stub","过冲","连接器","直通布局","T-stub","TVS_GND","Layout指南"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["USB_DP","USB_DM","ETH_TX+","ETH_TX-","ETH_RX+","ETH_RX-","HDMI_TX+","HDMI_TX-"]
---

# ESD 接口到 TVS 必须直通零分叉，L_stub 与 TVS 地电感决定过冲

> 来源依据：Texas Instruments `SLVA680` (*ESD Protection Layout Guide*) p4–p9 Figure 2-1、2-5、2-6、2-7、2-8 原图审计。

## 适用场景
连接器入口（USB、以太网、HDMI、按键/外接传感器口）的 TVS/ESD 保护器件 PCB 布局与过冲风险审查。

## 可验算规则
- **受保护端瞬态过冲公式**：`V_ESD = V_br(TVS) + I_ESD × R_DYN(TVS) + L × dI_ESD/dt`，其中 `Source → TVS` 分叉残桩电感 `L_stub`（原图 `L2`）与 TVS 接地路径电感（原图 `L3`）直接叠加到芯片引脚过冲。
- **亚纳亨即致命（IEC Level 4 示例）**：`8 kV` 接触放电约 `30 A`、`800 ps` 上升沿，`dI/dt ≈ 4 × 10^10 A/s`——仅仅 **`0.25 nH`** 额外寄生电感就会多出 **`+10 V`** 尖峰！
- **强制直通拓扑（`Fig. 2-5`）**：连接器焊盘 → **直穿 TVS 保护焊盘（零 T-stub 分叉、零前置过孔）** → 受保护芯片（TVS 紧贴连接器，受保护 IC 尽量远离 TVS）。若必须换层，**只允许在 TVS 后端换层**。
- **禁平行耦合与低感接地**：`Source → TVS` 未保护段严禁与其他已保护信号或敏感线平行靠近；走线优先直线/曲线，转角 `≤ 45°`；TVS 地脚同层宽铜落地并打多个就近大过孔直连相邻地平面以压低 `L3`。

## 适用边界
- `SLVA680` 专注 PCB 寄生路径布局；具体 TVS 结电容 `C_j`、插入损耗与 IEC 额定等级须查目标器件数据表并结合高速接口眼图核算。
