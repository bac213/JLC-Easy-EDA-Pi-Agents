---
lesson_id: pitfall-pcb-dcdc-hotloop-sw-fb-coupling
kind: pitfall
title: "Buck/Boost 脉冲热回路摆放优先级切勿弄反，高阻 FB 严禁贴近 SW 或穿电感下方"
stages: ["pcb","audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PCB","DC-DC","Buck","Boost","热回路","SW","FB","VOS","PGND","EMI"]
lcsc_ids: []
mpn_patterns: ["TPS543*","TPS562*","TPS612*","TPS621*","MP1584*","MP2359*","SY8089*","LM2596*"]
catalog_codes: []
net_patterns: ["SW","LX","PH","FB","VFB","VOS","PVIN","PGND"]
---

# Buck/Boost 脉冲热回路摆放优先级切勿弄反，高阻 FB 严禁贴近 SW 或穿电感下方

## 适用场景
同步/非同步 Buck 降压、Boost 升压开关电源功率级与反馈分压网络 PCB 局部布局审图。

## 坑点与根因
1. **脉冲热回路放远**：Buck 输入电流是脉冲（需 `Cin` 紧贴 `PVIN/PGND`），Boost 输出电流是脉冲（需 `Cout` 紧贴 `VOUT/PGND`）；把高 `di/dt` 电容甩到外圈或经长细线绕行，会造成剧烈开关振铃与 EMI 超标（TI `SLYT614` / `SLVA773`）。
2. **`SW` 铺成大铜皮天线**：盲目把 `SW/LX` 节点铺宽成散热铜面，会向邻近走线与空间强烈容性耦合高 `dv/dt` 开关噪声。
3. **高阻 `FB` 贴近 `SW` 或穿电感腹下**：反馈分压电阻放远离 IC 控制脚、或让 `FB` 线与 `SW`/功率电感近距平行，会直接把开关噪声注入误差放大器导致输出异常抖动甚至误保护。

## 正确做法
1. Buck 第一优先把小封装 `Cin` 同层紧贴 `PVIN/PGND` 闭合输入热回路；Boost 第一优先把 `Cout` 同层紧贴 `VOUT/PGND` 闭合输出热回路。
2. 电感 `SW` 焊盘朝向 IC 紧贴摆放，保持 `SW` 铜面积最小化（常规封装尽量同层直连，极密 WCSP 封装在保 `Cin` 紧贴前提下可按手册允许短线换层）。
3. `FB` 分压电阻紧贴控制脚，反馈采样点从输出电容 `Cout+` 焊盘独立 Kelvin 引出，全程远离 `SW` 节点与电感磁场区；`AGND` 与 `PGND` 于 IC 裸焊盘或主电容地端单点汇接。
