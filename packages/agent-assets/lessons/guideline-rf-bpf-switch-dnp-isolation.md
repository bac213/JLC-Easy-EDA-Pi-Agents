---
lesson_id: guideline-rf-bpf-switch-dnp-isolation
kind: guideline
title: "并行 BPF 的开关隔离、去耦回路与空贴残桩"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["bpf", "rf", "sdr", "sn74cbt3253", "dnp", "stub", "shielding", "via-fence"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: ["BPF_OUT", "BPF_S0", "BPF_S1", "BPF_OE1", "BPF_OE2"]
---

# 并行 BPF 的开关隔离、去耦回路与空贴残桩

先取得核准的开关选路表、装配变体和端口方向。将公共输入与输出置于相对边，避免跨层重叠、共用狭长回流和长距离贴走。分离并行带通通道及未选支路。控制线从指定端口沿边到开关，远离高阻节点。

2A 将每颗开关的去耦并接在电源脚与连续地之间，有磁珠时贴负载侧，缩短地回路。2B 让选通主线直过分叉。DNP 保留焊盘、支线和孔，逐变体记录长度与参考层。优先缩短空贴支线，不能把关断端口对地电容当作跨断口馈通。

屏蔽罩周边先核实与参考地的接触、开缝、穿越口和回流。采用 λ/20 时标明最高关注频率、传播介质和机械限制，仅作孔距初筛。分别测导通插损、关断馈通、相邻通道串扰和整组停带。测量底噪不足时不报达标。

依据为 TI SCDS018O pp.1–4、ADI AN-874 的交流参数定义、AN-1368 图 14–16。λ/20 为工程启发式。
