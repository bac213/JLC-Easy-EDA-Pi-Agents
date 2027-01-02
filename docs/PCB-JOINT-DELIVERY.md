# V44 联合逃线与成块交付

**结论**　按电波表已知的解码与计时网验收，自动开口的中间候选保留 205/221 个非地连接，另外 16 个连接分布在 9 条网。只有这 109 条完整网络的子集通过了复验。扩大到全部 118 条样本网或显示接口都不能签核。[回放数据及未通端点](./pcb-clock-joint-delivery.json)与[早期对照](./PCB-JOINT-ESCAPE.md)可分别查阅。

## 主脑如何使用

1. 按 [v43 分组流程](./PCB-AGENT-UPGRADE-PLAN.md#v43-的实际用法)派工。普通成块、脚本及工具库保存活动变体后，读取 `block.delivery`。其中 `local_groups` 是实际局部铜线连成的焊盘组，`open_local` 列出仍须合并的局部网络，`exits` 列出有外部端点的网络，`unverified` 提示缺失位号或歧义。这里测量电气连通性，整板净距与继承结果稍后复验。
2. 在真实板框的沙箱里试拼。主脑选定同一走廊上的信号网，包含局部只有一个焊盘的外网，必要时为每个块单独指定第一批网络。以下是一个隔离测试的请求。版本由当前物理草案提供，没有物理版本的工程可省略 `plan_revision`。

```json
{
  "plan_revision": "<当前版本>",
  "joint_escape": {
    "nets": ["A", "B", "S"],
    "window": 0,
    "budget_ms": 30000,
    "first_nets": {"R": ["A", "B"]}
  }
}
```

3. 从 `eda_pcb_block_pack` 的 `diagnostics.joint_escape` 读取 `windows`、`seams`、`attempts`、`verified`、`unfinished`、`unverified`、`sealed` 和 `rejected`。求解超时按整网剔除未完成的新增铜线，余下的网络还要经过独立复验。只有已核实的部分才会写入不可变的沙箱记录。单次试布不会生成待审单。最高 90 秒是本次求解预算，渲染、过滤和审查另计。
4. 传入 `joint_escape_id` 使用上次返回的 `checkpoint_id`，同时给出下一批 `joint_escape.nets` 即可增量续布。遗漏的旧任务仍计入未完成清单。更换位姿、旋转、变体、板况、约束、网表或分组后，旧记录不能套用。去掉旧编号，在新的位置重新生成出口。每份记录保存在工程的 `.eda-agent/pcb-joint-escape/je_*.json`，包含位姿、按块分开的铜线、过孔及端点承诺。
5. 完整验收时只传 `joint_escape_id` 与原拼板参数，去掉 `joint_escape`。用草案时还要传 `plan_revision` 和 `accept_plan=true`。通过原有局部连接、改组必验信号、手工 `required_connections`、实板既有连通性和物理校验后才生成 `staged_id`。启用新分组后使用返回的新记录编号和新版本。角色权限及最终审单流程沿用 v42，联合逃线禁止直接写板。原有 `trial_interfaces` 可以单独使用。

## 实现与边界

- [成块回执](../packages/agent-daemon/src/pcb/block-first/blockDelivery.ts)使用每个变体实际保存的局部坐标及铜线。脚本已经给出了铜线时，自动预览统计不能覆盖它。
- [出口分配](../packages/agent-daemon/src/pcb/block-first/jointPorts.ts)在公共坐标系计算相邻块间可分离的水平或垂直通道。多块共享网络按树连接，每条树边共用一个过孔。按端点投影排序，先产生中间、负向、正向三组候选，按 `window` 选择首选窗口，几何冲突时尝试备选。默认间距下限为 0.762 mm，按过孔外径和净距扩大。默认层使用工程可布层，排除专用参考平面。无法用轴向缝隙分开的嵌套块留待重新摆位或另行处理。
- [联合试布](../packages/agent-daemon/src/pcb/block-first/jointEscape.ts)按块顺序调用 Rust，其他块的焊盘、障碍物和已占用铜线仍保留在场景。每侧局部树只看到本块端点及它应接的临时焊盘。接合过孔只由一方添加。临时焊盘不进入继承、复验、待审单或实板。求解器未完成、局部断线、继承丢网、越过禁布区或封堵逃线时，按责任网移除新增铜线并重新检查。剩余补丁必须同时通过局部与整板复验。
- [状态保存](../packages/agent-daemon/src/pcb/block-first/jointCheckpoint.ts)和[正式服务](../packages/agent-daemon/src/pcb/block-first/service.ts)只按相同输入复用。复用时优先将旧位姿作为拼板起点，硬约束和本轮明确给出的新坐标仍然优先。预览与确认都复核真实焊盘。电气文件完整时要求原理图和 PCB 全部端点一致，缺少完整原理图文件时只能按当前 PCB 验连。
- 受保护的网络、已识别的电源、地、射频、敏感模拟、时钟及差分信号不由这个通用出口规划器布线。电源回流、阻抗、实际铺铜、机械与官方 DRC 独立签核。选择候选、重排拓扑或增大板框仍由主脑决定。

## 电波表离线实测

复用 230 × 160 mm 归档、T3/T3b 改组位姿和既有分批顺序。自动方案由正式出口规划器计算开口位置与端口次序，未输入解码线的成品铜线。实验沿用 1、2、16 层，线宽与净距 0.15 mm，过孔孔径 0.30 mm、外径 0.50 mm。解码两侧合计 60 秒求解预算，计时各批 45 秒。比较使用同一批 52 条解码网和 66 条计时网。手选对照使用原有裁剪区域和扩展算法，因而两组结果也包含求解范围和增量处理方式的影响。

| 候选 | 出口中心 Y，mm | 解码保留 | 左块左移 1 mm | 扩展后保留 | 扩展后未通网 | 过孔 | 铜线长，mm |
|---|---:|---:|---:|---:|---:|---:|---:|
| 原手选对照 | −75.0000 | 121/121 | 108/121 | 203/221 | 5 | 309 | 6595.3 |
| 自动 0 | −95.7676 | 121/121 | 104/121 | 205/221 | 9 | 295 | 6855.5 |
| 自动 1 | −104.0036 | 121/121 | 99/121 | 192/221 | 10 | 293 | 6809.3 |
| 自动 2 | −87.5316 | 117/121 | 95/121 | 未进入 | — | — | — |

- 自动 0 使用 13 个共同出口。首批 28 条计时网中，TM1_MINOR2 封住 U42.1、U42.2 的逃线，移除它后 27 条网贡献 36 个连接。第二批 38 条网触及预算，独立复验后保留 30 条网、48 个连接。最后再试 9 条仍未解决。121 + 36 + 48 = 205。完整 221 个连接的验收明确被拦下。重复回放的连通数一致，铜线长度和图元指纹有小幅变化。
- 相比原手选对照，自动 0 多保留 2 个连接、少用 14 个过孔，但增加约 260 mm 线长，未通网也增加 4 条。两个分支应分别保留，不能按单一计数决定落盘。左移试验说明只要相对位置改变，先前的联合验收就不能继续沿用。
- 加入了 T4 显示块的外形及障碍物。归档有 207 个器件外形，仅 71 件具备可核实的 691 个焊盘。19 条 TM_ 显示接口都缺少完整端点，求解前已拦下。实际三块同时通线使用独立三块夹具验证，尚未取得电波表三块全接口通过的实板证据。
- 205/221 约为 92.8%，只针对这个子集。按网表估算的 722 个整板非地连接换算，已验证部分约占 28.4%。没有证据表明已经完成整板大多数布线，也不能据此推算工时。

## 复现

在仓库根目录设置[归档变量和 Rust CLI](./PCB-QIMENG-TRIALS.md#数据边界和复现)。`delivery_extend` 是手选对照，`automatic_extend` 使用自动窗口。超时结果会受机器负载影响。

```powershell
bun run build:daemon
bun run typecheck:assets
bun test --timeout 90000 ./packages/agent-daemon/test/v43-physical-plan.test.mjs ./packages/agent-daemon/test/v44-joint-delivery.test.mjs
node packages/agent-daemon/scripts/eval-clock-layout.mjs --project $project --session $session --pins $pins --suite escape --batch delivery_extend
foreach ($window in 0, 1, 2) {
  node packages/agent-daemon/scripts/eval-clock-layout.mjs --project $project --session $session --pins $pins --suite escape --batch automatic_extend --window $window
}
```

[联合交付测试](../packages/agent-daemon/test/v44-joint-delivery.test.mjs)覆盖三块双向共用出口、旋转、缺端点、限层、超时、脚本铜线及 U24.3、U42.14 的受控封堵反例。[分组服务测试](../packages/agent-daemon/test/v43-physical-plan.test.mjs)覆盖服务重启、分批续布、记录失效、复验、审单与回退。
