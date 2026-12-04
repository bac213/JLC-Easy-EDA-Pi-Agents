---
name: yaml-contracts
description: EDA-Pi-Agent 双文件落盘契约规范（plan.yaml / plan.md 与 modules/<task_id>/circuit.yaml / design.md 的标准字段与校验示例）。
---

# 双文件落盘契约规范

每个项目在 `.eda-agent/` 下维护两层对称文件（Markdown 给人和 Agent 阅读，YAML 给程序和下游强校验）：

## 1. 全局计划：`.eda-agent/plan.yaml` + `plan.md`

```yaml
project: "智能温控板"
version: 1
tasks:
  - id: T1-power
    title: "5V 转 3.3V 电源模块"
    in_scope:
      - "USB Type-C 5V 输入保护与 ESD"
      - "5V 转 3.3V/500mA LDO 稳压及输入输出退耦"
    out_of_scope:
      - "电池充放电管理"
      - "MCU 复位与晶振电路"
    depends_on: []
    gate_mode: after_selection_locked
    status: pending
    canvas_region:
      x: 100
      y: 100
      width: 600
      height: 400
```

## 2. 单模块设计：`.eda-agent/modules/<task_id>/circuit.yaml` + `design.md`

```yaml
task_id: T1-power
module: "5V 转 3.3V 电源模块"
plan_changes:
  - "因压差与温升考虑，用户已拍板从 AMS1117 改为低静态电流 ME6211C33M5G-N"
ports:
  - name: VBUS_5V
    dir: power
    spec: "5V ±5%, max 500mA"
  - name: VDD_3V3
    dir: power
    spec: "3.3V ±2%, max 500mA"
  - name: GND
    dir: power
components:
  - ref: U1
    part: "ME6211C33M5G-N"
    lcsc: "C82942"
    eda_device_uuid: "<从 search_parts 获取的真实 UUID>"
    pkg: "SOT-23-5"
    note: "3.3V 500mA LDO"
  - ref: C1
    value: "1uF 16V X5R"
    lcsc: "C52923"
    pkg: "0402"
    note: "输入退耦，紧邻 VIN"
nets:
  VBUS_5V: ["U1.1", "U1.3", "C1.1"]
  GND: ["U1.2", "C1.2"]
  VDD_3V3: ["U1.5"]
```
