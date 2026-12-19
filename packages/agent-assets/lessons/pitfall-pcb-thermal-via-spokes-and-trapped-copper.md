---
lesson_id: pitfall-pcb-thermal-via-spokes-and-trapped-copper
kind: pitfall
title: "功率热焊盘过孔禁加十字辐条，盘内热孔不可用外围孔充数且须留宽铜扩散出口"
stages: ["pcb","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PCB","热焊盘","EPAD","热过孔","散热","辐条","大电流","电机驱动","Kelvin"]
lcsc_ids: []
mpn_patterns: ["DRV8*","TPS54*","TPS56*","MP*","LMR*","TMC22*","A4988*"]
catalog_codes: []
net_patterns: ["PGND","VM","VMOT","EPAD","ISENSE*","CS_P","CS_N"]
---

# 功率热焊盘过孔禁加十字辐条，盘内热孔不可用外围孔充数且须留宽铜扩散出口

## 适用场景
带底部裸露散热焊盘（EPAD / PowerPAD）的 DC-DC、LDO、电机驱动、功率 MOSFET 与电流采样电阻 PCB 布局。

## 坑点与根因
1. **热过孔套用花焊盘辐条（Thermal Relief）**：EDA 默认覆铜连接给热过孔加上细十字辐条，直接腰斩热扩散截面积，实测热成像核心温度显著抬高（TI `SLVA959B Fig. 2-3 / 3-1`）。
2. **拿外围地孔充抵盘内热孔 & 铜皮被信号线围困**：热焊盘正下方缺垂直热孔阵列，或周围被低速走线截断只留一条窄出口，导致热量卡在芯片底部散不到外围大铜面（`SLVA959B Fig. 2-2 / 2-4`）。
3. **采样电阻非 Kelvin 接法**：`ISENSE+/ISENSE-` 从大电流主干铜皮外侧分叉引入铜箔压降，使限流阈值严重偏移。

## 正确做法
1. 在裸露热焊盘正下方布置规则热过孔阵列（典型 `0.20–0.30 mm` 钻孔、`1.0–1.2 mm` 节距，与内/底层地铜 **360° 全周 Solid Via 实连**），并与器件外围联结孔分开核算。
2. 优先把低速信号线让出功率铜面，为热焊盘及功率脚留出多方向宽铜扩散出口；大电流路径采用多过孔并联（单颗 `0.3 mm` 过孔保守按 `0.5–1.0 A` 估算，须按 IPC-2152 复核）。
3. 电流采样电阻采用真正 Kelvin 四线接法，从两焊盘内侧中心对称引出细差分线直连采样放大器。
