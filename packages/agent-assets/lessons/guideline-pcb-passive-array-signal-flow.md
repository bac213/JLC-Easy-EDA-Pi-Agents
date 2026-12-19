---
lesson_id: guideline-pcb-passive-array-signal-flow
kind: guideline
title: "2B 无源链与对称阵列按焊盘顺序和信号流排布"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["bpf", "array", "passive-array", "rf", "toroid", "symmetry", "signal-flow"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 2B 无源链与对称阵列按焊盘顺序和信号流排布

适用有成对入口和出口的多路滤波器、无源链或对称模拟支路。先核装配状态与端口映射，再按工单 refs、region_box 和 boundary_ports 排布。芯片、去耦小区和功率热回路只由各自所有者移动。

1. 将开关按状态展开，按连接关系提取信号串联骨架，把对地支路挂回原节点。DNP 不形成导通边，仍保留焊盘、孔、短桩和装配净空。桥接、环路、歧义或不唯一通路交回审查，不按位号猜顺序。
2. 先按实际封装变换焊盘。U 形通道按每翼切口展开，用同一物理方向读取两端次序。固定端口、单层同条带存在逆序时，返回第一对冲突和尝试过的姿态，不能交换网名。零逆序后继续检查出口截面、禁区和地回流。
3. 串联器件沿流向，支路信号端贴连接节点。仅对明确匹配的同规格组施加镜轴或共轴约束。验证绕线成品外形、允许方向、焊盘、过孔和高度。缺空间退 Macro，局部冲突退对应工单。未实际布线时标为待布通验证。

依据为 Murata 等 TCAD 1996 的 Sequence-Pair、Chang 等 DAC 2000 的 B*-Tree 及 Lin 等 TCAD 2009 的对称岛。端口与 DNP 约束为 PCB 工程推导。
