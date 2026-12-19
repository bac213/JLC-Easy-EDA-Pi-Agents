---
lesson_id: guideline-st-an4488-stm32f4-minimum-hardware
kind: guideline
title: "STM32F4 最小系统须按电源域、VCAP、NRST、BOOT、SWD 与晶振逐脚核查（ST AN4488）"
stages: ["selection","pcb","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["STM32F4","MCU","VDD","VDDA","VREF+","VCAP","NRST","BOOT0","SWD","HSE","LSE","最小系统"]
lcsc_ids: []
mpn_patterns: ["STM32F4*"]
catalog_codes: []
net_patterns: ["VCAP1","VCAP2","VDDA","VREF+","BOOT0","NRST","SWDIO","SWCLK"]
---

# STM32F4 最小系统须按电源域、VCAP、NRST、BOOT、SWD 与晶振逐脚核查

> 来源依据：STMicroelectronics `AN4488 Rev 7` (*Getting started with STM32F4xxxx MCU hardware development*) p7–p15、p25–p38 原图与表格审计。

## 适用场景
STM32F401/F405/F407/F410/F411/F412/F413/F423/F427/F429/F446/F469/F479 最小系统原理图选型、审查与 LQFP/BGA PCB 电源对布局。

## 可验算规则
- **数字主电源域**：每对 `VDD/VSS` 就近配 `100 nF`（按 `Fig. 23` 成对贴脚与双过孔闭环），全芯片另加总储能电容最小 `4.7 µF`、典型 `10 µF`。
- **模拟与参考电源域**：`VDDA` 须配 **`100 nF + 1 µF`**（非仅一颗 `100 nF`！），`VSSA` 接同一供电地；独立 `VREF+` 配 `100 nF + 1 µF` 且满足 `VDDA − 1.2 V ≤ VREF+ ≤ VDDA`、`VREF+ ≥ 1.7 V`；无外部电池时 `VBAT` 须连 `VDD` 并配 `100 nF`。
- **核电稳压电容 `VCAP`（致命易漏！）**：内部稳压器开启时，双脚 `VCAP1/VCAP2` 各配 **`2.2 µF`（`ESR < 2 Ω`）**；仅单脚 `VCAP1` 封装配 **`4.7 µF`（`ESR < 1 Ω`）**，严禁把 `VCAP` 错接 `VDD`！
- **复位与启动**：`NRST` 典型外接 `100 nF` 抗 EMS（低功耗可降至 `10 nF`）；`BOOT0`（及具 `BOOT1` 型号）典型经 `10 kΩ` 定默认启动电平，复位后第 4 个 `SYSCLK` 上升沿锁存。
- **调试接口（SWD）**：`PA13/SWDIO`（内上拉）与 `PA14/SWCLK`（内下拉）连同 `NRST`、`VREF`、`VSS` 成组引出至调试座。
- **STM32F4 晶振特例**：`AN4488 Fig. 18` 对 F4 系列 LSE 明确推荐 `CL ≤ 7 pF`（`CL1/CL2 ≤ 15 pF`），**避免直接使用 `12.5 pF` 32.768 kHz 晶体**（另联立 `AN2867` 校验 `gmcrit`）；4/6 层板为推荐起始叠层。

## 适用边界
- 本规范严格限定 **STM32F4xxxx 系列**（`VCAP2`、`VDDUSB`、`BOOT1`、`PDR_ON` 依具体子型号与封装数据表核定），绝不可直接把 F4 的 `VCAP` 或 `LSE CL ≤ 7 pF` 规则硬套到非 STM32F4 MCU。
