---
lesson_id: guideline-ti-snla387-ethernet-phy-layout
kind: guideline
title: "以太网 PHY 的 MDI 对内偏斜、磁性件开窗和回流"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["eth", "ethernet", "phy", "mdi", "magnetics", "rmii", "rgmii"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["ETH_MDI_*", "RGMII_*", "RMII_*", "MDI_TXP", "MDI_TXN", "MDI_RXP", "MDI_RXN"]
---

# 以太网 PHY 的 MDI 对内偏斜、磁性件开窗和回流

适用于带隔离磁性件的铜缆以太网。先识别 PHY、磁性件、连接器和速率，分别处理 MDI 线段、器件下方以及 MAC 侧时序。

1. 采用 TI SNLA387 的设计可按每对 MDI 小于 2 in、差分 100 Ω ±10% 初筛。1 Gbit/s 的对内长度差按 20 mil、100/10 Mbit/s 按 50 mil 检查。沿线保持连续参考层，减小支线和换层，换层时就近提供回流。逐段检查，避免先失配、终点补齐。
2. 普通应用在指定器件处建议开窗器件层与下一层，汽车应用至少这两层并推荐全层。约 20 mil 外扩仅为起点。另按磁性件专节留出禁布区，核对分立变压器与集成磁性件 RJ45 的例外、隔离耐压和厂商图纸，不要把开窗沿整对线延伸。
3. 按 PHY 和防护件参考设计确认 ESD 侧别、机壳泄放及共模端接。RMII/RGMII 另算时钟、封装、内部延迟和板级时序预算。缺 PHY 型号、速率或叠层时列出缺项，禁止直接判通过。

依据为 TI SNLA387《Ethernet PHY PCB Design Layout Checklist》§2，尤其图 2-1 至 2-4。
