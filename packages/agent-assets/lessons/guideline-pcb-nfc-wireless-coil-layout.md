---
lesson_id: guideline-pcb-nfc-wireless-coil-layout
kind: guideline
title: "NFC (13.56 MHz) 与 Qi 无线充电 PCB 平面螺旋线圈设计与版图规范"
stages: ["pcb", "pcb_floorplan"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["nfc", "qi", "wpc", "wireless", "charging", "coil", "spiral", "rfid", "13.56mhz", "inductor", "keepout", "eddy", "线圈", "无线充电"]
lcsc_ids: []
mpn_patterns: ["ST25R*", "ST25DV*", "PN532*", "MFRC522*", "RC522*", "NTAG*", "NT3H*", "BQ510*", "BQ500*", "IP680*", "XKT*"]
catalog_codes: []
net_patterns: ["NFC_*", "ANT_*", "COIL_*", "WPC_*", "RFID_*"]
---

# NFC (13.56 MHz) 与 Qi 无线充电 PCB 平面螺旋线圈设计与版图规范

需要绘制平面螺旋 PCB 线圈时，优先直接调用 PCB 脚本工具库内置工具 **`eda_pcb_tool_run(mode="tool", tool_id="coil.planar_spiral", ...)`**（支持预演看图与 `apply=true` 原子落盘可撤销），严禁手搓坐标盲画。

## 1. 磁通与多层串联铁律
- **多层同向增磁（Series-Aiding）**：双层/四层线圈必须保证各层电流环绕方向一致（如 L1 外→内逆时针 + L2 内→外逆时针），切忌在背面简单镜像翻转走线方向导致磁场抵消（$L \approx 0$）。`coil.planar_spiral` 已通过「X 镜像 + 逆序遍历」与空心区/外圈错位过孔严格保证 1~8 层同向增磁与零通孔短路。
- **全层禁铺铜防涡流（Copper Keepout）**：线圈导体投影区及中心磁通孔径内外扩 ≥ `1.5~2.0 mm` 的所有铜层严禁铺设地铜、静填充或内电层，否则交变磁场诱导涡流导致电感骤降、Q 值塌陷、读卡距归零或严重发热。务必保持 `add_keepout: true`（在 Layer 12 `MULTI` 自动建立 `[6,7,8]` 禁铺铜/禁填充/禁内电层区域），并在之后执行 `pour.gnd_plane` 时自动避让。

## 2. NFC (13.56 MHz) 关键指标
- **目标电感范围**：读卡器芯片（ST25R3916 / PN532 / MFRC522）通常目标 **`1.0 ~ 3.0 µH`**（宽范围 `0.8 ~ 5.0 µH`），留出充足自谐振频率余量（**$f_{SRF} \ge 2.5 \times 13.56\text{ MHz} \approx 34\text{ MHz}$**）。
- **无源标签芯片（ST25DV / NTAG213 / NT3H2111）**：直接传入芯片手册给定的内部谐振电容 **`chip_capacitance_pf`**（如 ST25DV = `28.5 pF`、NTAG213 = `50 pF`），工具会自动计入线圈自身寄生电容 $C_p$ 反推最佳匝数。
- **4 层板慎用相邻 0.2 mm 内层堆叠**：13.56 MHz 线圈尽量走单层或外层 `[1, 2]`（1.6 mm 板厚层间电容低），避免在 0.2 mm 紧贴相邻层堆叠高匝数导致 $f_{SRF}$ 崩塌。
- **匹配网络紧贴馈电口**：EMC 滤波电感与串联/并联 NP0(C0G) 匹配电容紧贴线圈 `T1/T2` 馈电口对称摆放，避免长引线引入杂散电感。

## 3. Qi / WPC 无线充电 (100~205 kHz) 关键指标
- **大电流载流与铜损控制**：发射端（如 WPC A11，目标 ≈ `6.3 µH`）与接收端（通常 `6 ~ 18 µH`）工作电流大，优先采用 **2 oz 铜厚**、宽走线（`0.5 ~ 0.8 mm+`）与 **`via_count: 2 ~ 3` 多过孔并联**降低换层电阻与温升；若总 $R_{dc} > 2.5\ \Omega$ 且功率 ≥ 5 W，建议评估外接多股利兹线线圈 + 铁氧体磁屏蔽片。
- **电容耐压选型**：无线充谐振槽电容在共振峰承受高压与大纹波电流，须选用 C0G/NP0 或薄膜电容并留足 ≥ 2 倍耐压余量。

## 4. EasyEDA Pro DRC 双端网络提醒
- 平面 PCB 铜线圈在直流下是连续单导体：若原理图两端连接到不同网络（如 `ANT_P` 与 `ANT_N`）且未放置 2 脚线圈/短接符组件，整圈直接桥接两焊盘会触发 EasyEDA 短路 DRC。应在原理图使用 2 脚线圈封装、0 Ω / Net-Tie 短接符，或采用对称双半圈中点串电容拓扑。

依据：ST AN2866 / AN5276、NXP AN11564、Mohan et al. (IEEE JSSC 1999) 与 WPC Qi A11 线圈规范。
