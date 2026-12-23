---
lesson_id: blueprint-ports-nets-consistency
kind: pitfall
title: "电路蓝图 ports 与 nets 必须一一对应，缺 nets 会让下游同名 NetPort 悬空"
stages: ["selection","orchestrator","script","audit"]
severity: blocker
trust_level: verified
pinned: false
stale: false
tags: ["circuit.yaml","ports","nets","NetPort","跨页","审图"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 电路蓝图 ports 与 nets 必须一一对应，缺 nets 会让下游同名 NetPort 悬空

## 适用场景
多页原理图工程中，选型子会话交付 `circuit.yaml` 时只把「页内器件网络」写进 `nets`，却把跨页信号仅声明在 `ports`。

## 坑点与根因
`ports` 声明了跨页信号（如 `CAN_TX`、`SPI_*`、`LED_*`、`BP_*`）但 `nets` 表没有对应引脚条目时，脚本阶段不会在主控引脚上放置同名 `NetPort`，下游页的同名 `NetPort` 找不到对端，信号在网表层面实际悬空。服务端 `submit_artifact` 已对未落网的非电源信号端口启用硬拦截报错。

## 正确做法
1) 选型交付前逐条核对「每个非电源 `port` 是否都在 `nets` 中绑定真实 `位号.引脚`」，仅「本页不消耗的过路/透传电源轨」可豁免并在 `spec` 中显式注明（如“透传/不消耗”）；2) 主会话审图时对照 `design.md` 全引脚分配表复核 `nets` 覆盖率，若需修订先 `read` 原 `circuit.yaml` 再用 `submit_artifact(write_mode='replace')` 完整落盘后才 `lock`（勿直接 `append` 破坏 YAML 缩进）；3) 脚本施工时为每个对外信号端口在对应引脚放置同名 `NetPort`，网名大小写/下划线与蓝图完全一致。
