---
lesson_id: yaml-contracts
kind: guideline
title: "双文件落盘契约规范（plan.yaml / circuit.yaml / design.md 与位号约束）"
stages: ["orchestrator","selection","script","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["yaml","plan.yaml","circuit.yaml","design.md","submit_artifact","位号","契约","落盘"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 双文件落盘契约规范（plan.yaml / circuit.yaml / design.md 与位号约束）

> 适用场景：编写或校验 `.eda-agent/plan.yaml`、`plan.md`、`modules/<task_id>/circuit.yaml`、`design.md` 以及调用 `submit_artifact` 分步落盘时查阅。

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
```

- 留空 `canvas_region`，不要预填像素宽高框；通过 `target_page` 实现一模块一图页隔离。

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
  - ref: U101
    part: "ME6211C33M5G-N"
    lcsc: "C82942"
    eda_device_uuid: "<从 search_parts 获取的真实 UUID>"
    pkg: "SOT-23-5"
    note: "3.3V 500mA LDO"
  - ref: C101
    value: "1uF 16V X5R"
    lcsc: "C52923"
    pkg: "0402"
    note: "输入退耦，紧邻 VIN"
nets:
  VBUS_5V: ["U101.1", "U101.3", "C101.1"]
  GND: ["U101.2", "C101.2"]
  VDD_3V3: ["U101.5"]
```

## 3. 位号与落盘规则
- **位号轻度规范**：`ref` 用简洁英文缩写 + 数字（如 `U101`、`R101`、`C101`、`Q101`、`D101`、`FB1`、`SW1`、`TVS1`、`RFC1`），禁止下划线长变量名（如 `R_LED_R`、`C_VBUS1`），功能写进 `note`。多模块推荐按百位段分段编号（`100/200/300`）防止跨页撞号。
- **引脚精确映射**：`components` 必带已核验 `lcsc` 与 `eda_device_uuid`；`nets` 必须精确到 `位号.引脚号`（如 `U101.1`）。
- **分步落盘防超时**：内容较长时，分 2~3 次调用 `submit_artifact`——先传 `finalize: false` 配合 `write_mode: "replace" | "append"` 写入/追加单文件，写完后再以 `finalize: true` 触发电气校验与状态流转。已经成功暂存的模块在网络重试或检查点调用中可以省略本次 `circuit_yaml/design_md`，工具会保留已有文件。首次调用仍需至少提供一项内容。
- **蓝图修订权属**：`script` 子会话无权覆写 `circuit.yaml` 或 `design.md` 正文（仅追加施工记录）。局部修订（如极性调整、实测引脚号同步）由 `orchestrator` 直接调用 `submit_artifact` 落盘后再派发脚本。
