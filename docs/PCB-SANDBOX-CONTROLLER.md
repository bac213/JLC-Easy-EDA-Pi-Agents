# V45 有预算的 PCB 沙箱比较

控制器在同一个工程快照上比较多个完整的拼板候选。每次推进最多执行一个新方案，未改善时重新加载最佳分支的位姿、铜线和过孔，复验后交回主脑。比较操作不生成待审单，不调用实板写入或撤销。

## 电波表实测

[回放数据](./pcb-clock-routing-control.json)固定 [v41 的解码布局和手选开口](./PCB-JOINT-ESCAPE.md)，先验收解码部分，再用三种顺序扩展计时网。每个分支最多四批，每批求解预算 45 秒。三条分支共享同一组 52 条解码网、66 条计时网和 221 个目标连接。解码网络作为必须保留的关键端点。旧手选开口与 [v44 自动窗口](./PCB-JOINT-DELIVERY.md)有不同的试验条件，205/221 的自动窗口记录仍然有效。

| 计时网络试布顺序 | 真实端点保留 | 可见整板剩余 | 过孔 | 铜线长，mm | 本轮后保留 |
|---|---:|---:|---:|---:|---:|
| 时分组优先，再走其余网 | 203/221 | 145 | 309 | 6595.2 | 203 |
| 时分组、五条难网、其余网 | 200/221 | 148 | 304 | 6666.9 | 203 |
| 五条难网、时分组、其余网 | 195/221 | 153 | 263 | 6107.4 | 203 |

三次都遇到了单批时间限制。回放剔除不完整网后重新验连，保留第一条分支。重新打开临时目录中的控制器历史和铜线记录后，完整验通 113 条网、203 个连接，其余 5 条网还有 18 个连接未通。验收 221 个连接的结果仍为 blocked。回放结束清理临时工程，仅保留汇总回执。

早期归档三种顺序分别为 203、201、194。受求解时间限制等因素影响，本次后两个数字有变化。独立的确定性测试把归档数字按不同顺序送入选择器，每次都保留 203。真实回放调用正式评分、预算登记、分支持久化和恢复函数，三种顺序由试验脚本明确给定。自动切换窗口、恢复候选和 HTTP 工具链另用隔离工程验证。

整板剩余数取自 71 件、691 个已知焊盘的空铜投影，起点为 348。全部 207 件的原理图非地连接需求估计为 722。归档未覆盖 19 条显示接口的完整焊盘。上述结果不能证明整板已通，也不能用于估算整个项目的工时降幅。

## 使用流程

主脑在真实板框及全部成块就绪后，向 `eda_pcb_block_pack` 提交首轮试验。这里使用隔离工程的网名。启用物理分组时每次都要带 `plan_revision`。已有成块承诺通过 `required_connections` 一并提交。

```json
{
  "joint_escape": {"nets": ["A","B","S"], "budget_ms": 30000},
  "routing_control": {"action":"advance","max_trials":6,"critical_nets":["S"]}
}
```

- 初次调用返回 `diagnostics.routing_control.control_id`。续跑只需 `{"routing_control":{"action":"advance","control_id":"rc_..."}}` 与当前分组版本和必要的会话选择。重发相同的初始任务会找回同一比较记录。[v46.2](./PCB-ROUTING-BUDGET.md) 自动安排 3 至 6 轮，也可显式指定 1 至 9 轮。各候选求解上限相同，保留时间额度按剩余轮数计算。几何拼板、校验和渲染时间另计。
- `current` 是最新试验，`best` 是历史最佳，`restored` 表示本次返回了复验后的旧分支。分数包含可见整板未通、指定范围未通、过窄间隙数、剩余飞线跨度、线长、过孔和本轮耗时。`delta_vs_previous_best` 负值表示整板未通下降。仍要核对 `eligible`、`cause`、`nets`、`blockers`、`unverified` 和 `timed_out`。完整工单被移到文件时，摘要仍保留当前结果和最佳记录编号。
- `status` 和 `restore` 复验已有最佳，不启动新求解。重启后调用 `analyze.routing_global`，`sandbox_comparisons` 最多列出当前工程快照最近三组比较。实板观测、预测结果、官方 DRC 和沙箱排名分开保存。
- `next` 指示下一轮动作。被堵时优先调整责任网顺序，超时时拆分优先批次，接口未通时换开口。也会比较旋转可移动块、扩大块距的方案。达到轮次上限、没有新方案或缺少端点证据时停止。自动比较范围限于当前分组和真实板框。移动单个挡路件、改变归属、增加板框面积仍由主脑依据诊断另建候选，机械尺寸变更沿用原有确认流程。
- 取 `best.checkpoint_id` 作为 `joint_escape_id`。部分成果可接着用 v44 增量续布。全部通过时去掉 `routing_control` 和 `joint_escape`，按原拼板参数复验，物理草案另带 `accept_plan=true`。只有普通验收路径签发的 `staged_id` 才可交给审单角色。

## 比较和恢复规则

[控制器](../packages/agent-daemon/src/pcb/block-first/sandboxController.ts)将目标、硬性端点、关键网、预算、输入板况、铜线、保护规则、锁、物理版本及候选块纳入比较范围。与目标无关的未保护线段重新生成 ID 不刷新预算。真实几何或保护对象变化使旧快照失效。恢复时还会比较实际编译补丁和位姿，再从真实焊盘验连。审单与写入继续检查当前精确图元。

[成块服务](../packages/agent-daemon/src/pcb/block-first/service.ts)用局部成块承诺、用户指定的端点、关键网、已观察的既有连通组与物理校验作硬条件。完整性未知、端点退化、重新开路、硬冲突或计数不一致均不得成为最佳。超时仅保留已剔除失败网并独立复验的完整子集。v43 草案全部必验接口仍由正式拼板验收拦截，阶段性最佳不豁免最终验收。

通过硬条件的候选按整板未通、范围未通、过窄间隙、飞线跨度、铜长、过孔、计算开销依次比较。不同分支的铜线不会合并。比较历史保存在工程的 `.eda-agent/pcb-routing-control`，可复用铜线保存在 `.eda-agent/pcb-joint-escape`。试验开始前先登记额度，并发冲突拒绝重复运行。若服务中断，预留时限到期后计为中断轮，不重复扣费重试同一方案。

## 落盘后核对

[实板回读](../packages/agent-daemon/src/pcb/block-first/landingMonitor.ts)用于来自控制器的拼板单。统一补丁服务在画布写锁中先保存预期状态，写入后重新捕获实板，按微米网格对比位姿、线段、过孔和各非地网真实焊盘连通组。几何相同的线段更换 ID 或首尾方向仍可匹配。

`landing_check.status=hold` 表示需要核对，不得重新发送写入请求。统一补丁服务暂停该板的后续补丁、原理图导入和写入型 CLI 脚本。只读检查仍可用，系统不自行执行撤销。审单角色调用 `eda_pcb_patch(action="reconcile_landing")`。若现场等于预期则返回 matched，等于原板则返回 original。其他差异要核对当前编辑和撤销检查点，确认采用现场状态后才传 `accept_observed_stamp`。若期间再次变化，旧确认值无效。该机制无法阻止人手操作编辑器，官方 DRC 和实板签核仍须独立执行。

## 复现

在仓库根目录设置[归档变量和 Rust CLI](./PCB-QIMENG-TRIALS.md#数据边界和复现)，运行以下命令。

```powershell
bun run build:daemon
bun run typecheck:assets
bun test --timeout 90000 ./packages/agent-daemon/test/v43-physical-plan.test.mjs ./packages/agent-daemon/test/v44-joint-delivery.test.mjs ./packages/agent-daemon/test/v45-sandbox-control.test.mjs
node packages/agent-daemon/scripts/eval-clock-layout.mjs --project $project --session $session --pins $pins --suite escape --batch controller
```

[选择及回读测试](../packages/agent-daemon/test/v45-sandbox-control.test.mjs)覆盖变更图元 ID、保护对象、超时、关键端点、预算、并发、中断、实板预测不符、回读失败和检查点。写入队列与 HTTP 测试使用模拟编辑器，不操作用户的实板。
