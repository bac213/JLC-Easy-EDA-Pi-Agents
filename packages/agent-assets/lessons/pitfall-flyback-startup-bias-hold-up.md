---
lesson_id: pitfall-flyback-startup-bias-hold-up
kind: pitfall
title: "反激控制器启动偏置与辅助绕组接管"
stages: ["audit"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["flyback", "startup", "uvlo", "vaux", "hold-up"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["FLYBACK_VAUX", "PWM_CHOLD"]
---

# 反激控制器启动偏置与辅助绕组接管

## 适用场景
有独立启动支路和辅助绕组供电的反激控制器。

## 坑点与根因
启动定时电容与控制器供电储能电容的作用不同。启动电流先退出而辅助绕组尚未接管，偏置电压可能跌破 UVLO。

## 正确做法
画出启动源、储能电容、控制器和辅助绕组的补能路径。由启动初始电压下限扣除最大关断阈值、寄生压降和裕量，求可用压降。对最长供电缺口积分净放电电流，检查 CHOLD,eff·ΔVallow 能否覆盖缺失电荷。另查轻载折返、重复启动与漏电。不把此时序套到浮动高侧驱动。

依据为 TI SLUA373 图 2 及 pp.2–6。原例 C1 控制定时，实物应核验辅助绕组和控制器供电波形。
