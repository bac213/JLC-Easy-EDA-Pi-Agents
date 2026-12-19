---
lesson_id: guideline-rf-24ghz-matching-and-pcb-antenna-layout
kind: guideline
title: "2.4 GHz PCB 天线、馈线和匹配网络的版图交接"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["rf", "antenna", "matching", "ifa", "2.4ghz", "cpwg"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["RF_ANT", "ANT_FEED"]
---

# 2.4 GHz PCB 天线、馈线和匹配网络的版图交接

按实际芯片、频段、天线类型、板边方向、材料和层叠选参考设计。仅对指定的 50 Ω 段算微带或共面波导几何。PA、LNA 和天线的最佳端口阻抗由目标频点、功率与匹配参考面决定。

1. 逐层叠对辐射臂、短路臂、馈点、参考地边缘与天线净空。TI AN043 图 3 的 W1=0.90 mm 对应接地过孔臂，W2=0.50 mm 对应馈电臂和蛇形线，仅适用该模板。保留设计本身的地和短路结构，禁止通用清铜操作误删。
2. 馈线下保持连续参考平面，换层时就近提供回流。保持匹配单元串并联次序、并联器件地路径和器件方向，避免测试支线。ST AN5165 的约 λ/10 缝合建议没有指定波长介质。按叠层选择波长模型，λ/20 属项目策略。
3. 天线禁布范围、叠层或连接器位置缺失时请求图纸。最终机壳、电池与线缆就位后复测匹配、效率与方向图，几何检查通过不能替代整机验证。

依据为 TI SWRA117D §4.3、图 3 和表 1，SWRA328 的 OTA 试验，ST AN5165 Rev 11 与 AN5457 Rev 3。
