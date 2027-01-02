---
lesson_id: yaml-contracts
kind: guideline
title: "双文件落盘契约规范（plan.yaml / circuit.yaml / design.md 与位号约束）"
stages: ["orchestrator","selection","script","validate","audit","pcb"]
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
    target_page: "P1_Power_USB"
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
  - ref: U1
    part: "ME6211C33M5G-N"
    lcsc: "C82942"
    eda_device_uuid: "<从 search_parts 获取的真实 UUID>"
    pkg: "SOT-23-5"
    note: "3.3V 500mA LDO"
  - ref: C1
    value: "1uF"
    lcsc: "C52923"
    pkg: "0402"
    note: "输入退耦（16V X5R），紧邻 VIN"
nets:
  VBUS_5V: ["U1.1", "U1.3", "C1.1"]
  GND: ["U1.2", "C1.2"]
  VDD_3V3: ["U1.5"]
```

## 3. 位号、标称值、网络命名与落盘规则
- **全局连续短位号（禁止百位段跳号）**：`ref` 用简洁英文缩写 + 连续短序号（如 `U1`、`R1`、`C1`、`Q1`、`D1`、`FB1`、`SW1`、`TP1`），禁止下划线长变量名（如 `R_LED_R`、`C_VBUS1`），也**不要使用 `100/200/300` 百位段跳号**（会拉宽阻容丝印并制造空洞）。多模块按已有模块各前缀最大号顺延接续（派发简报与 `instantiate_subcircuit` 会自动给出下一可用号，`submit_artifact` 会拦截跨模块撞号）；全板完工后还可在 S4 终审用 `eda_sch_tidy(operations=["reannotate"])` 按图面从左到右统一重排并原子回写 `circuit.yaml`。
- **纯标称 `value`（严禁把全部参数堆进 `value`）**：被动件 `value` **只写纯净标称值**（如 `"100nF"`、`"10uF"`、`"5.1k"`、`"10k"`），严禁把耐压/材质/精度/温漂塞进 `value`（如 `"100nF 50V X7R"`、`"5.1k 1%"` 会造成原理图宽字叠字并触发立创 EDA `ATTRMATCHCODE` 警告）；耐压、介质、精度、封装与功能一律写进 `note`。
- **网络命名契约（决定下游自动识别标准电源/地/负压符号与直连干线）**：
  - **正电源轨**：统一用标准前缀 `VCC_*` / `VDD_*` / `AVDD_*` / `DVDD_*` / `VBUS_*` / `VBAT_*` / `VSYS_*` 或电压名 `+5V` / `+3V3` / `3V3`（如 `VDD_3V3`、`AVDD_5V`、`DVDD_1V8`、`VBAT_RAW`）；**避免** `V1V8`、`VA_5V` 等非标准缩写前缀（否则下游 `eda_sch_connect` 无法自动识别为电源符号）。
  - **负电源轨**：统一用 `VEE_*` / `VNEG_*` / `-5V` / `-12V`（如 `VEE_5V`、`VNEG_5V`、`-5V_ANA`）；**切勿**起成 `VAN_5V`（易误判为正 5V）。
  - **地网络（按符号域区分）**：通用/数字地用 `GND`、`DGND`、`GND_*`、`*_GND`（如 `GND_BAT`，勿用 `BAT_NEG`）；模拟地用 `AGND`、`AGND_*`、`*_AGND`（如 `AGND_DAC`）；功率/大地用 `PGND`、`PGND_*`、`*_PGND`、`PE`。
  - **局部串联/滤波中间节点**：磁珠→电感中间点、开关节点、反馈节点等仅同子块内部直连的节点，带 `_MID` / `_SW` / `_FB` / `_FILT` / `_NODE` 后缀且**不**列入 `ports`（如 `AVDD_5V_MID`、`BUCK1_SW`、`BUCK2_LX`、`BUCK1_FB`），由下游直接物理连线。
  - **多实例网络正则契约（决定下游 PCB P0→P5 走线优先级与同类型多路分组，统一格式 `[模块前缀_]类型[编号][_信号]`，任意多路同类型网络均原生支持）**：
    - **P0 射频/天线/晶振/差分（进入 Rust `priority ≥ 100` 硬保护通道）**：射频/线圈用 `RF<n>_*` / `ANT<n>` / `NFC<n>_ANT` / `NFC<n>_AC0/1` / `COIL<n>_A/B`（如 `NFC1_ANT`、`NFC2_ANT`、`RF1_2G4`、`LORA_RF_TX`）；晶振/参考时钟用 `XTAL<n>_IN/OUT` / `OSC<n>_XI/XO` / `HSE<n>_*` / `LSE_*` / `MCLK<n>` / `BCLK<n>`；差分对用成对后缀或显式接口名 `USB<n>_DP/DN`、`CAN<n>_H/L`、`RS485_<n>_A/B`、`ETH<n>_TX<k>_P/N`、`MIPI<n>_D<k>_P/N`、`HDMI<n>_*`、`LVDS<n>_*`、`DIFF<n>_P/N`（只有 `*_P` 与 `*_N` 成对出现才判差分，单根低有效控制如 `RST_N`/`CS1_N`/`BUZZ_PWM_N` 不会被误判为差分）。
    - **P1 功率开关热环路 / 大电流主轨 / 高阻敏感模拟（进入 Rust `priority ≥ 100`）**：开关节点用 `BUCK<n>_SW` / `DCDC<n>_LX` / `SW_<rail>` / `BOOST<n>_SW`；高阻/模拟采样用 `VBAT<n>_SENSE` / `ISENSE_<n>` / `ADC<n>_IN` / `BUCK<n>_FB` / `VREF_<v>` / `NTC<n>`（后缀 `_SENSE`/`_SNS`/`_FB`/`_ADC` 优先于电源前缀，绝不会被误判为大电流电源轨）；主电源输入用 `VBUS<n>_*` / `VIN<n>_*` / `VBAT<n>_*` / `VOUT<n>_*`。
    - **P2 逻辑电源与退耦**：`VSYS_*` / `VDD<n>_*` / `VCC<n>_*` / `AVDD_*` / `DVDD_*` / `+3V3`。
    - **P3 高速/并行数字总线**：`SPI<n>_SCK/MOSI/MISO`、`QSPI<n>_*`、`SDIO<n>_*`、`EMMC_*`、`RMII<n>_*`、`I2S<n>_*`、`RGB_*`、`DDR_*`（多路同类自动按 `SPI1`/`SPI2`、`SDIO1`/`SDIO2` 分组）。
    - **P4 低速通信与控制/检测信号（PCB 布线自动礼让 P0~P2）**：`I2C<n>_SDA/SCL`、`UART<n>_TX/RX`、`SWDIO`/`SWCLK`、`PWM<n>_*`、`BUZZ_*`；控制/使能/检测标志必须带明确后缀（`_EN<n>`、`_PG`、`_DET`、`_FLT`/`_FAULT`、`_RST`/`_RSTB`、`_INT<n>`、`_IRQ<n>`、`_FD`、`_LPD`、`_CS<n>`、`_NSS<n>`，如 `RF24_EN`、`NFC_FD`、`NFC_LPD`、`VBUS_EN`、`LBO_N`），避免与射频或电源前缀冲突。
- **端口方向枚举、电源/信号分工与落网硬门禁**：`ports[].dir` 规范取值为 `in` / `out` / `inout` / `power`（模拟/基准/无源端口写 `inout`）；**其中 `dir: power` 仅声明模块电源/地接口，在立创 EDA 原理图中一律通过标准电源/地符号（`flags`）天然全局跨页互通，严禁对 `VBAT_*`/`VDD_*`/`GND` 放 `NetPort`**（`NetPort` 仅用于 `in`/`out`/`inout` 跨页/跨块普通信号线）。**所有非电源信号 `ports` 必须在 `nets` 中有同名条目及真实落网引脚，否则 `submit_artifact` 硬拦截报错**（仅本页不消耗的过路/透传电源轨如 `VBUS_5V` 可在 `spec` 注明“透传/过路/不消耗”作为非阻断提示放行）；`components` 必带已核验 `lcsc` 与 `eda_device_uuid`（唯独嘉立创原生零 BOM 短接标志 `short_flag: true` 例外，用于桥接两条同节点电源/地别名，如 `SH1.1` 接 `VBUS_TYPEC`、`SH1.2` 接 `VDD_5V`，无需 `lcsc`/`eda_device_uuid`，系统自动跨页识别其等价别名组）；`nets` 必须精确到 `位号.引脚号`（如 `U1.1`）。
- **分步落盘防超时**：内容较长时，分 2~3 次调用 `submit_artifact`——先传 `finalize: false` 配合 `write_mode: "replace" | "append"` 写入/追加单文件，写完后再以 `finalize: true` 触发电气校验与状态流转。已经成功暂存的模块在网络重试或检查点调用中可以省略本次 `circuit_yaml/design_md`，工具会保留已有文件。首次调用仍需至少提供一项内容。
- **蓝图修订权属**：`script` 子会话无权覆写 `circuit.yaml` 或 `design.md` 正文（仅追加施工记录）。局部修订（如极性调整、实测引脚号同步）由 `orchestrator` 直接调用 `submit_artifact` 落盘后再派发脚本。

## 4. PCB 交接与宏规划契约：`.eda-agent/pcb-brief.yaml` 与 `pcb-floorplan.yaml`

- 调用 `eda_pcb_save_brief` / `eda_pcb_floorplan_preview` / `eda_pcb_save_floorplan` 时**优先直接传结构化 JSON 对象参数 `brief` / `floorplan`**（由服务端自动校验并序列化为合法 YAML，彻底避免手写长 YAML 缩进错位）；严禁编造 Schema 之外的顶层字段（额外说明统一写入顶层 `notes`）。
- **`pcb-brief/v1` 精确字段骨架**：
  - `schema_version`: `"pcb-brief/v1"`
  - `source`: `"agent_contract" | "human_schematic" | "hybrid"`（**必须是枚举字符串，非对象**）
  - `project_name`: 工程名（必填）；`pcb_id?`；`dnp_refs?: string[]`；`notes?`
  - `modules`: `[{ id, name, role?, archetype?: "ic_star"|"passive_array"|"power_loop"|"hybrid_bank", anchor_refs: string[], refs: string[], dnp_refs?: string[], power_domains?: string[], layout_guidelines?: (string | { lesson_id?, rule })[], isolation_note?, summary? }]`
  - `nets`: `[{ name, signal_class: "clock"|"diff_pair"|"analog_sensitive"|"rf"|"power_rail"|"power_gnd"|"high_speed"|"reset_ctrl"|"gpio"|"misc", priority: "critical"|"high"|"normal"|"low", module_ids?, source_pin?, sink_pins?, current_ma?, trace_width_mm?, clearance_mm?, diff_peer?, route_note? }]`
  - `decoupling_and_peripherals`: `[{ ref, value?, role: "decoupling"|"series"|"pullup"|"pulldown"|"rc_filter"|"bias"|"feed"|"termination"|"other", target_ic, target_pin?, target_pin_name?, net(必填), return_net?, priority_near?, dnp?, verified, uncertain_reason? }]`
  - `pin_functions`: `[{ ref, pin, name, net?, note? }]`
  - `uncertain_items`: `[{ id, target(必填), question(必填), candidates?, resolved_answer?, verified }]`
- **`pcb-floorplan/v1` 精确字段骨架**：`schema_version: "pcb-floorplan/v1"`、`board_outline_mm?: { width, height, min_x?, min_y?, max_x?, max_y? }`、`power_tree: [{ rail, from_ref, to_refs, max_current_ma?, note? }]`、`zones: [{ module_id, label, x_mm, y_mm, width_mm, height_mm, layer?: "top"|"bottom"|"both", keepout_note? }]`、`anchors: [{ ref, module_id, x_mm, y_mm, rotation_deg?, layer?: "top"|"bottom", fixed?, rationale? }]`、`inter_module_flows: [{ from_module, to_module, nets, signal_class?, preferred_corridor?, note? }]`、`notes?`。
