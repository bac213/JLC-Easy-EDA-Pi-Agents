---
lesson_id: pitfall-pcb-pad-reversal-belly-wrap
kind: pitfall
title: "两脚阻容焊盘极性朝反会导致穿腹折返线，应优先 180° 翻转而非强行绕行"
stages: ["pcb"]
severity: caution
trust_level: verified
pinned: false
stale: false
tags: ["PCB","极性","翻转","折返线","穿腹","0402","0603","局部引线"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# 两脚阻容焊盘极性朝反会导致穿腹折返线，应优先 180° 翻转而非强行绕行

## 适用场景
高密度主件周边 0402/0603/0805 串联电阻、上拉电阻与旁路电容的局部姿态审查。

## 坑点与根因
当两脚器件连接主件的那一端焊盘朝向外侧（背对主件）时，同层铜线无法穿过小型贴片封装两焊盘之间，只能从器件侧面绕一个大 U 型弯再折返回去，不仅拉长路径、增加转角，还会封死相邻引脚的出线走廊。

## 正确做法
先看 `routes_summary.blocked_items` 与局部图黄色建议线：凡局部引线出现绕本体 U 型折返、或因焊盘背对主件导致 `local_route_unresolved`，优先对可旋转无极性 R/C 执行 `{"kind":"rotate","ref":"...","turn":180}` 沙盒验证；严禁仅为了省 0.05 mm 噪声做无意义旋转，也严禁把同层线画穿两焊盘之间。
