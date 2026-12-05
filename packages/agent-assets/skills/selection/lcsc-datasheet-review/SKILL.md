---
name: lcsc-datasheet-review
description: 选型子会话专属指南：使用 search_parts、fetch_datasheet 与 PDF 阅读工具进行零幻觉芯片选型与手册核验的标准步骤。
---

# 立创选型与手册核验标准流程

1. **搜索候选（`search_parts`）**：
   - 先用具体型号或英文参数词搜索（如 `3.3V LDO SOT-23`、`CD4066`、`555`）；
   - 优先挑选 **实时库存充足**、**阶梯价合理**、且 **`has_eda_footprint: true`**（带 `eda_device_uuid`）的器件；
   - 对比 `params` 中的核心电气参数（工作电压、电流、导通电阻、温度范围），先筛掉明显不达标的候选。
2. **拉取手册（`fetch_datasheet`）**：
   - 对核心 IC 必须调用 `fetch_datasheet(lcsc_id)` 下载官方 PDF，拿到 `local_path`。
3. **定向精读 PDF（PDF MCP 工具）**：
   - **禁止一次读取整本上百页手册**！先查总页数/目录（前 1~3 页），再按页码精准读取以下 4 个章节：
     1. **Pin Configuration / Pin Functions**（核对每个引脚号与名称）
     2. **Absolute Maximum Ratings**（极限耐压/功耗）
     3. **Recommended Operating Conditions**（工作电压/压差/使能电平）
     4. **Typical Application Circuit & Internal Equivalent Circuit**（外围推荐电容/电阻/电感/上拉下拉，以及保护器件内部二极管拓扑——严禁把 USB Type-C `CC1/CC2` 接入 `SRV05-4` 等带 `VBUS` 上拉钳位二极管的 rail-to-rail ESD 阵列，防 `VBUS=0V` 冷插拔倒灌钳死 CC 握手；USB 2.0 `D+/D-` 优先用 `USBLC6-2SC6` 或多余通道悬空，保护 `CC` 须用独立对地 TVS）
4. **落盘 `design.md` 与 `circuit.yaml`**：
   - `design.md` 中必须写明：选型对比表、手册页码摘录（如 `p.4 Pinout`、`p.11 Typical Application`）、关键参数计算与 PCB/布局注意事项；
   - `circuit.yaml` 的 `components` 务必带上 `lcsc` 与 `eda_device_uuid`，`nets` 必须精确到 `位号.引脚号`（如 `U1.1`）。
