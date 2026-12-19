---
lesson_id: guideline-rf-bpf-toroid-coupling
kind: guideline
title: "HF/VHF 并行带通滤波器的磁环姿态、间距与互感复核"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["bpf", "toroid", "rf", "sdr", "hf", "vhf", "t50-2", "magnetic-coupling"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# HF/VHF 并行带通滤波器的磁环姿态、间距与互感复核

适用多路 LC 滤波器中的绕线磁环。先标出有意耦合对，再检查非相邻级、首末级和并行通道之间的意外耦合。铁粉芯 T50-2 涂覆后外径上限 13.21 mm、高度上限 5.33 mm。占位另加线径、引脚弯折、固定胶、装配公差和盖板余量。

登记孔轴、绕组缺口、引线环方向和成品边缘净距。平放圆环在板面旋转 90° 不改变孔轴。允许立装时才把真正轴向正交列为候选，同时缩小引线环，分离首末级并避开输入输出长距离并行。不得承诺统一最小毫米数或固定隔离增益。

按相同端接和装配条件比较姿态与间距组合。低于自谐振、同一夹具与固定几何下，可由串联同向和反向电感之差除以 4 估算互感。最终比较目标路插损、邻路泄漏和最差停带，保留测量底噪与未选通道状态。缺实测时只给候选排序。

依据为 Micrometals T50-2 Rev 20190524 尺寸表、ADI《Avoid PC-Layout Gotchas in ISM-RF Products》电感方向章节。姿态和间距试验为本项目建议。
