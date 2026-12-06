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
3. **定向精读 PDF（PDF MCP 工具，严格克制截屏）**：
   - **禁止一次读取整本上百页手册**！先用文本方式（`mcp__pdf_reader__read` / `search`）查目录（前 1~3 页）并按页码精准读取以下 4 个章节；仅在纯文本无法识别引脚图/框图时，才按单页调用 `mcp__pdf_reader__inspect`（`scale <= 3`，且单模块总截图不超过 **2~3 张**，避免大图塞爆上下文拖慢推理）：
     1. **Pin Configuration / Pin Functions**（核对每个引脚号与名称）
     2. **Absolute Maximum Ratings**（极限耐压/功耗）
     3. **Recommended Operating Conditions**（工作电压/压差/使能电平）
     4. **Typical Application Circuit & Internal Equivalent Circuit**（外围推荐电容/电阻/电感/上拉下拉，以及保护器件内部二极管拓扑——USB Type-C `CC1/CC2` 可接**独立对地 TVS**，但应避免接入 `Pin5=VBUS` 的 rail-to-rail 阵列如 `SRV05-4`/`USBLC6`：其在 3.0A/PD 充电头 `vRa=0.80V` 冷插拔时易因 `VBUS=0V` 上管钳位（`~0.6V`）诱发兼容性拒发 5V，PD 高压下更会击穿；纯 5V 方案 `D+/D-` 优先用 `USBLC6-2SC6`，若复用 `SRV05-4` 护 CC 须将 `Pin5` 悬空并另配 VBUS 保护）
4. **落盘 `design.md` 与 `circuit.yaml`**：
   - `design.md` 中必须写明：选型对比表、手册页码摘录（如 `p.4 Pinout`、`p.11 Typical Application`）、关键参数计算与 PCB/布局注意事项；
   - `circuit.yaml` 的 `components` 务必带上 `lcsc` 与 `eda_device_uuid`，`nets` 必须精确到 `位号.引脚号`（如 `U1.1`）。
