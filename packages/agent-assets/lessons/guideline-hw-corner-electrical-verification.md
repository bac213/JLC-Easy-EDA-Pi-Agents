---
lesson_id: guideline-hw-corner-electrical-verification
kind: guideline
title: "板级电路选型与审图的「最坏装配角」确定性电气验证规范"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["电气验证","eda_sch_electrical_verify","最坏角","容差","I2C","LC滤波","LDO","Buck","运放","电平匹配","选型规范"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 板级电路选型与审图的「最坏装配角」确定性电气验证规范

> 适用工具：内置双级确定性验证工具 `eda_sch_electrical_verify`（Tier-1 13 项最坏角解析计算器 + Tier-2 纯安全 Rust 微型 MNA 线性 AC/瞬态引擎），零外部仿真器依赖。

## 1. 核心原则：名义值通过 ≠ 装配最坏角通过；缺证据必须报 `UNKNOWN`
- 绝不能只用电阻/电容标称值或器件 `typ` 值签发电气通过；必须带入实装容差、总寄生电容区间与芯片 `min/max` 保证规格扫最坏角。
- 缺少数据手册关键 `min/max` 参数、器件边界条件缺失或负载范围未明确时，**必须显式标记 `UNKNOWN` 并列出缺口清单**，严禁用理想电源或经验猜值伪造 `PASS`。

## 2. 八大免加密原厂模型的板级必验解析检查
1. **可调 LDO (`ldo_feedback`)**：考虑反馈偏置电流方向 `Vset = Vref·(1 + Rtop/Rbot) + I_FB·Rtop`，按 `Vref / R / I_FB` 最坏角核查压差余量 `Vin_min − Vset_max − Vdrop_max(I,T) > 0` 及静态功耗 `(Vin − Vout)·Iout + Vin·Ignd`；另查 EN 门限与 Cout/ESR 稳定域。
2. **Buck 降压 (`buck_power_stage`)**：校验分压公式并防止 `FB` 错接 `SW` 或下臂 DNP 悬空；连续导通下核算 `D ≈ Vo/Vi`、`ΔI_L = (Vi−Vo)·D/(L·f_s)`、`I_pk = I_out + ΔI_L/2`，核对电感 `Isat ≥ 1.3 × I_pk` 及占空比/最小导通关断时间边界。
3. **无源 RC 滤波 (`rc_filter`)**：必须计入源阻抗 `R_s` 与负载 `R_L`，真实单极点截止为 `f_c = 1 / [2π·((R_s + R) ∥ R_L)·C_eff]`（考虑 MLCC 直流偏压衰减后的有效容值 `C_eff`，非标称值）。
4. **带载 LC 滤波 (`lc_filter`)**：**严禁把谐振点 `f0 = 1/(2π√LC)` 当成 `-3 dB` 截止频率！** 例如 `L=10 µH, C=1 µF, R_L=2 Ω` 时 `f0 = 50.33 kHz`（`Q = 0.632`），但真实 `-3 dB` 半功率点为 **`44.47 kHz`**（误差达 `5.86 kHz`）；须用真实负载传递函数求解半功率交点并检查高 Q 谐振峰。
5. **运放线性区（按需用 Tier-2 `mna` / `TIAN_AC` 或手算核验）**：同时校核直流偏置点是否触碰**输入共模范围（CMVR）**与**带载输出摆幅边界**（轨到轨运放重负载下也无法贴死电源轨！），并核对输入偏置电流与失调电压经噪声增益放大后的直流误差。
6. **I2C 开漏上拉 (`i2c_pullup`)**：合并总线全部实装并联上拉 `R_eq`，用 `t_r(30%→70%) ≈ 0.8473 · R_eq · C_b` 扫最慢角（`R_max, C_b_max`）核对上升时间（Fast-mode `≤ 300 ns`），并扫最快角（`R_min, V_pu_max`）核对最弱器件灌电流 `I_OL = (V_pu_max − V_OL_max) / R_eq_min`。*典型陷阱：`3.3 kΩ` 在 `100 pF` 名义角 `279.6 ns` 看似通过，但在 `+1%, 120 pF` 最慢角飙至 `338.9 ns` 超限 FAIL！*
7. **LED 限流 (`led_series`)**：按最坏角（最高 `Vs`、最低 `Vf`、最小 `R`）核算最大电流与电阻功耗 `I²R` 降额，按最差低压角核对能否可靠点亮。
8. **数字电平与防反灌 (`logic_levels`)**：逐接收端核查 `NMH = VOH_min − VIH_min > 0`、`NML = VIL_max − VOL_max > 0`，并专门检查**输入绝对耐压与局部掉电时通过 I/O ESD 二极管的倒灌路径**。

## 3. 波形诊断防伪纪律
- 若结合仿真波形诊断振荡器/开关稳态：必须明确分离**启动窗口**与**稳态尾窗**，零幅度或衰减至直线的波形算出的周期没有任何频率意义，绝不可据此误判起振。
