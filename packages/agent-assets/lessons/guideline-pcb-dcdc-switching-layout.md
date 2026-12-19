---
lesson_id: guideline-pcb-dcdc-switching-layout
kind: guideline
title: "Buck/Boost 开关电源 PCB 热回路、SW 节点与 FB 采样布局指南（TI SLYT614 / SLVA773）"
stages: ["pcb","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["PCB","DC-DC","Buck","Boost","热回路","SW","FB","PGND","AGND","开关电源","Layout指南"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# Buck/Boost 开关电源 PCB 热回路、SW 节点与 FB 采样布局指南

> 来源依据：Texas Instruments `SLYT614` (*Five steps to a great PCB layout for a step-down converter*) 与 `SLVA773` (*Five Steps to a Good PCB Layout of a Boost Converter*) 原厂图例审计。

## 1. 第一铁律：先分清脉冲热回路在哪一侧（Buck 看输入，Boost 看输出！）
开关电源最主要的 EMI 辐射与振铃源是高 `di/dt` 不连续脉冲换流回路，**Buck 与 Boost 的第一摆放优先级恰好相反**：
- **Buck（降压）**：输入侧为脉冲电流，输出电感侧为连续电流。第一优先级必须将**高频输入电容 `Cin`（小封装优先）紧贴 IC 的 `PVIN` 与 `PGND` 引脚**，用最短最宽同层铜皮闭合换流环：`Cin+ → PVIN → 高侧管 → SW → 低侧管/续流管 → PGND → Cin−`。
- **Boost（升压）**：输出侧为脉冲电流，输入电感侧为连续电流。第一优先级必须将**高频输出电容 `Cout` 紧贴 IC 的 `VOUT` 与 `PGND` 引脚**，最短宽铜闭合换流环：`SW → 整流管 → VOUT → Cout+ → Cout− → PGND → 低侧管 → SW`；输入电容位置优先级低于输出脉冲环。

## 2. 第二铁律：SW 节点铜皮「宁紧凑勿铺大」，但兼顾封装特例
- `SW / LX / PH` 节点兼具高 `dv/dt` 与高 `di/dt`，是天然电场天线：电感紧贴 IC 摆放且 `SW` 焊盘朝向 IC，保持 `SW` 覆铜面积**仅够满足载流与短连**，绝不可像 GND/VOUT 那样大面积铺铜。
- **封装特例（防死板误判）**：常规 QFN/SOIC 尽量同层直连 `SW` 不打孔；但极密 WCSP 封装（如 TI `TPS62360`，`SLYT614 Fig. 7`）当 `SW` 夹在 `VIN` 与 `PGND` 之间且同层引出会破坏 `Cin` 紧贴位置时，允许短线过孔引出 `SW` 到电感，**优先保住输入热回路完整性**。
- 可选 `RC` 吸收器（Snubber）与自举电容 `C_BST` 须就地紧靠 `SW` 与 `PGND`/`BST`，不留长支路。

## 3. 第三铁律：高阻 `FB` 走线与 `VOS` 独立取样严格隔离噪声区
- 分压电阻 `Rtop / Rbot` 必须**紧贴控制芯片 `FB` 引脚**放置，把高阻抗 `FB` 节点走线压到最短；走线与电阻严禁平行贴近 `SW` 铜皮或从功率电感正下方穿过。
- 反馈取样点与 `VOS`（输出电压感测）须从**输出电容 `Cout+` 焊盘正端独立 Kelvin 引出**（绝不从电感焊盘或大电流主干中途搭接）；若需跨区保住顶层完整 `PGND` 铜面，可将 `VOS/FB` 经由完整地平面遮蔽的底层专线绕回。

## 4. 第四铁律：PGND 与 AGND/静地单点汇接、散热铜向外扩散
- 功率大电流回流（`PGND`）与小信号控制地（`AGND` / `FB` 下拉电阻地 / 软启动电容地）在局部走线分离，于**IC 裸露地焊盘或输入/输出主电容地端做单点低阻抗汇接**；通往外围地平面的过孔置于局部功率热回路外侧。
- 在保持 `SW` 紧凑的同时，尽量向多方向加宽 `PGND`、`VIN`、`VOUT` 静态铜面以兼顾载流与散热。
