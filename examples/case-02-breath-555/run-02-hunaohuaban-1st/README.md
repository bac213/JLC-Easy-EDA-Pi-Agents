# Run 02：第一届「胡闹画板」（11 厂牌 12 模型接力压测）

> **所属用例**：[`case-02-breath-555`](../)（模型兼容测试） · **共用提示词**：[`../prompt.md`](../prompt.md) · **状态**：✅ 原理图 + PCB + 丝印 + 终审已跑完并附防篡改审计包与 `.epro2`（终审 `needs_fix`，诚实留档）

## 实验目的
验证本平台 **无损串行工作流 + 按站拆角色 + 硬护栏底座（Rust 3D / MNA / 官方 DRC / 经验卡 / `cotGuard` / 双轨评审契约）** 的模型解耦能力：开局零五大闭源主力，把冷门/跨界/免费/平价模型凑成混编战队接力跑同一份 555 环形呼吸灯板，中途按真实翻车情况现场换人替补，最后共有 **`12` 个独立模型（`11` 家独立厂商）** 实际参与了这块板子的诞生。

## 实测概览（核验自 [`audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip`](./audit/eda-audit-bundle-555%E7%81%AF_hunaohuaban-1st-2026-12-30T02-12-20.zip)）

| 指标 | Run 02 第一届胡闹画板 | 对比 Run 01 `DeepSeek` 基线 |
|---|---|---|
| 审计包 ID / 格式 | `aud_20261230021220_f6a666c9`（`eda-audit-bundle/v1`，`19.41 MiB`，**`181/181` 文件 `VALID`**） | `aud_20261229162033_ec613133`（`24.13 MiB`，`198/198` `VALID`） |
| 哈希链台账 (`ops-ledger.jsonl`) | **`VALID`**（`388` 条，`tail=7e1e40c7004bb035d564857deef85029fccfbbec93fefa6715593bbc6bb4fed0`） | `VALID`（`603` 条） |
| 可回放步骤 (`replay-plan`) | **`228/228`**（`mutate=119`, `verify_gate=109`, `skipped=0`） | — |
| 基准环境 | `v0.3.2-rc.3+`（commit `d977932`，`win32/x64`，含 `v28`/`v29` 全部修复） | `v0.3.2-rc.3`（commit `242f51d`） |
| 会话 / 轮次 / 总时长 | `12` 会话 / `518` 轮 / `189m45s`（均 `22s`/轮） | `10` 会话 / `603` 轮 / `174m34s`（均 `17s`/轮） |
| Token 总消耗 / 缓存命中 | **`50,322,123`**（较基线 **`-61.4%`** · 缓存 `89.5%`） | `130,212,144`（缓存 `97.5%`） |
| 费用说明 | 已计价部分 **`\$6.3920`**（另含魔搭魔粒及未配单价的 `opencode-go-extra/subq-savant-1.5` `80` 轮） | `\$0.0102` + Coding Plan 订阅 |
| 工具调用 / 成功率 | `736` 次 / **`94.6%`**（硬错 `38` · 软败 `2`） | `838` 次 / `91.5%`（硬错 `68` · 软败 `3`） |
| 熔断 / 中断 / 报错轮 | `5` / `15` / `28`（主要来自阵亡模型与 `grok-4.7` `429`） | `0` / `2` / `6` |
| **`pcb_silkscreen` 工具成功率** | **`92.0%`**（`112` 次调用，`v28`/`v29` 修复后 **`+22.4%`**！） | `69.6%`（`102` 次调用） |
| 导出内置校验摘要 | **`sch_drc: PASS` · `sch_audit: PASS` · `pcb_sim: PASS`** · `pcb_dfm: FAIL` | `sch_audit: PASS` · `pcb_dfm: PASS` · `pcb_sim: PASS` · `sch_drc: FAIL` |
| 实机 PCB 闸门（`copper_revision=0`, `silk_revision=3`） | **`ratlines: PASS (0)` · `detailed_drc: PASS (0 错 / 0 警)` · `simulate: PASS (0/1w)` · `dfm_silkscreen: PASS (0/25w)`** · `dfm_electrical: FAIL (13b/10w)` → `needs_fix` | — |

## 实际阵亡与替补战报（12 模型 / 11 独立厂商接力）

| 角色槽位 | 首发模型（厂商） | 结果 | 替补模型（厂商） | 备注 |
|---|---|---|---|---|
| `orchestrator` | `inclusionAI/Ling-3.0-flash:auto`（蚂蚁百灵） | ❌ 首派上下文告急 | **`opencode-go/gpt-6-luna`**（OpenAI） | 救火成功（`100.0%` 工具成功率），但贡献了「误判 `SW1` 穿本体 + 双开脚本 + 先 `close` 后查 + 邮件灭火」名场面 |
| `selection` | `XingChen-AGI/Xing4.0-29B-A4B`（星辰） | ❌ 2 轮卡死（`49.5k` tok，均 `2m11s`） | **`mistral/mistral-5-nano`**（Mistral 法国猫猫） | 全场劳模：`85` 轮 / `14.7M` / `96.5%` 缓存 / `\$0.27` |
| `script` | `opencode-go/mimo-v2.6-flash`（小米） | ❌ `WIRE>U2` 雷霆大思考 360s 熔断出局 | **`opencode-go/hy4-flash`**（腾讯混元） | 性价比之神：`41` 轮 / `2.7M` 搞定 `T2` `27/27` 器件仅 **`\$0.04`** |
| `audit` | `Shanghai_AI_Laboratory/Intern-S2-Preview`（上海 AI Lab 书生） | ❌ `Low` 档成功反杀 `SW1` 误判、清干净 `CC1/CC2`，最后 1 步 `eda_pcb_save_brief` 超时 | **`vertex-xai/xai/grok-4.7`**（SpaceXAI） | 魔搭 3 进 0 出（完赛率 `0%`）；`grok-4.7` 接手完成交接建档 |
| `pcb_floorplan` | `vertex-xai/xai/grok-4.7`（SpaceXAI） | ❌ 遇 `gcloud` `10s` 刷新超时 + `429 RESOURCE_EXHAUSTED` | **`google-vertex/gemini-robotics-er-2-preview`**（Google 具身机器人） | 跨界惊喜：空间推理模型接手 `96` 轮（均 **`5.6s`**、`0` 报错）把 `6` 颗 LED 环形摆件与双层走线干到官方 DRC `0/0`！ |
| `pcb_layout` | **`opencode-go/step-5`**（阶跃 StepFun） | ✅ 一竿子到底 | — | `2` 会话 / `43` 轮 / `91.7%` 工具成功率 / `\$0.68` |
| `pcb_review` | **`opencode-go/muse-ember-1.1`**（Meta） | ✅ 一竿子到底 | — | 全场最值：**`100.0%`（`21` 次）· 均 `4.0s`/轮 · 仅 `\$0.0111`**，揪出 10 条真实约束违反 + 1 处 `jlc_acute_angle` 检测器误判 |
| `pcb_silkscreen` | **`opencode-go-extra/subq-savant-1.5`** → `opencode-go/subq-savant-1.5`（SubQ） | ✅ 过丝印 DFM（`0 blocker`） | — | **`92.0%` 工具成功率**（`silk_revision=3`）；背面绘出正弦呼吸波双框插画，`V1.0 2026-12` 日期修复实机生效！ |
| `pcb_handoff` | `opencode-go/longcat-2.5`（美团 LongCat） | ⚪ 遗留兼容槽，未触发 | — | 已合并至 S4（`audit`）；探活实测纯文本，勿放看图站 |
| `general` / `library` | `google/gemma-4-26b-a4b-it-maas`（Google 开源） | ⚪ 本例零触发 | — | 全器件来自立创官方库 |

### 按模型统计（核验自 `scanProjectAudit` / 审计包）
| 模型 | 轮次 | Token | 缓存命中 | 均耗 | 错 / 断 | 费用 |
|---|---:|---:|---:|---:|---:|---:|
| `mistral/mistral-5-nano` | `85` | `14,725,684` | `96.5%` | `9.3s` | `2 / 0` | `\$0.2689` |
| `opencode-go-extra/subq-savant-1.5` | `80` | `12,189,619` | `95.8%` | `22.2s` | `0 / 7` | `\$0.0000`* |
| `google-vertex/gemini-robotics-er-2-preview` | `96` | `8,031,437` | `87.3%` | `5.6s` | `0 / 2` | `\$4.0813` |
| `opencode-go/gpt-6-luna` | `32` | `3,431,218` | `92.6%` | `7.4s` | `1 / 0` | `\$0.0745` |
| `opencode-go/hy4-flash` | `41` | `2,746,496` | `91.5%` | `13.1s` | `4 / 0` | `\$0.0357` |
| `opencode-go/step-5` | `43` | `2,235,139` | `86.2%` | `12.8s` | `3 / 0` | `\$0.6803` |
| `opencode-go/mimo-v2.6-flash` | `56` | `2,163,922` | `85.2%` | `76.0s` | `6 / 5` | `\$0.0751` |
| `modelscope/Shanghai_AI_Laboratory/Intern-S2-Preview` | `22` | `1,288,782` | `0.0%` | `67.1s` | `3 / 0` | `\$0.0000`* |
| `opencode-go/subq-savant-1.5` | `7` | `1,205,059` | `80.3%` | `38.5s` | `0 / 0` | `\$0.0527` |
| `vertex-xai/xai/grok-4.7` | `30` | `1,138,252` | `73.5%` | `13.9s` | `9 / 0` | `\$1.1125` |
| `opencode-go/muse-ember-1.1` | `15` | `650,001` | `87.6%` | `4.0s` | `0 / 0` | `\$0.0111` |
| `modelscope/inclusionAI/Ling-3.0-flash:auto` | `8` | `467,015` | `60.0%` | `10.2s` | `0 / 0` | `\$0.0000`* |
| `modelscope/XingChen-AGI/Xing4.0-29B-A4B` | `3` | `49,499` | `48.1%` | `131.3s` | `0 / 1` | `\$0.0000`* |

> `*` 魔搭按魔粒计次；`opencode-go-extra` 自定义 provider 未配置单价，实际非零费用未计入 `\$6.3920`。

### 按 Agent 角色统计
| 角色 | 会话 / 轮次 | Token | 工具成功率（调用） | 熔断 / 中断 | 费用 |
|---|---|---|---|---|---|
| `selection` | `2 / 88` | `14.8M` | `96.0%`（`224`） | `0 / 1` | `\$0.2689` |
| `pcb_silkscreen` | `1 / 87` | `13.4M` | **`92.0%`**（`112`） | `3 / 7` | `\$0.0527`* |
| `pcb_floorplan` | `1 / 117` | `8.8M` | `89.8%`（`127`） | `0 / 2` | `\$4.8273` |
| `script` | `3 / 97` | `4.9M` | `95.8%`（`96`） | `2 / 5` | `\$0.1107` |
| `orchestrator` | `1 / 40` | `3.9M` | **`100.0%`**（`61`） | `0 / 0` | `\$0.0745` |
| `pcb_layout` | `2 / 43` | `2.2M` | `91.7%`（`48`） | `0 / 0` | `\$0.6803` |
| `audit` | `1 / 31` | `1.6M` | `97.9%`（`47`） | `0 / 0` | `\$0.3665` |
| `pcb_review` | `1 / 15` | `0.7M` | **`100.0%`**（`21`） | `0 / 0` | `\$0.0111` |

### Top 报错工具（共 `38` 硬错 / `2` 软败）
`read`（`12` 硬错）、`eda_pcb_tool_run`（`11` 硬错 / `1` 软败，较 Run 01 的 `40` 硬错大幅下降）、`eda_sch_place`（`4`）、`ocr_datasheet_pages`（`3`）、`web_search`（`3`）。

## 4 个隐含工程考题与本轮亮点验收
- [x] **555 供电下限**：正确选用 **CMOS `LMC555CMX/NOPB`**（`U2`），S4 原理图终审 **`0` 错 `0` 警**（`48` 件 / `28` 网）。
- [x] **USB-C C-to-C 兼容**：`TYPE-C 6PIN`（`J1`）`CC1`/`CC2` 各独立一颗 `5.1kΩ`（`R2`, `R3`）+ `PESD5V0S1BLN`（`D2`, `D3`）+ `Q1 AO3401A` 防反接 + `SS14` 防反灌 + `SMBJ5.0A` TVS。
- [x] **平滑呼吸 ≠ 方波闪烁**：`RC 包络`（`R9 18kΩ` + `C8/C9 22µF` + `R10 1kΩ` + `R11 1MΩ`，截止频率 `0.16~0.27Hz`）+ `AO3400A` 低边驱动（`R12 4.7Ω`）+ 6 路独立 `120Ω` `NCD0805R1`（物理验算最坏电流 `23.68mA < 25mA`）。
- [x] **环形排布与 `v29` 丝印修复验证**：6 颗 LED（`LED3`~`LED8`）正六边形环形排布，Top/Bottom 丝印均显示正确本机日期 **`V1.0 2026-12`**（`dateText="auto"` 实机验证生效！），背面绘制正弦呼吸波双框插画；`Type-C`/`SW1`/`J2` 齐靠顶边。

## 诚实记录：未闭环项、小瑕疵与平台新发现
- **PCB 终审 `needs_fix`（`dfm_electrical: FAIL`）**：`muse-ember-1.1` 如实拦截了 **`10` 条真实 `pcb-constraints.yaml` 违反**（`R6` 侵入 `J2`、`D1/D2/D3` 侵入 `J1` 北缘 `3mm` 装配留空；`VDD_BAT`/`VBAT_RAW`/`VBUS_5V`/`VBUS_PROT`/`VCC_5V`/`LED_K` 共 `6` 处 IPC-2152 颈缩），未涂绿放行。
- **平台/工具待修点（本轮真实暴露）**：
  1. `jlc_acute_angle` 检测器把八方向走线的 `45.0°` 方向改变角（实为 `135°` 钝角内角）误判为酸陷阱 blocker（`DFM-002/003/004`）；
  2. `subsession(dispatch)` 需补 **同任务槽活跃会话防双开锁**，并在回调文案中澄清 `idle` ≠ 已退出（治 `gpt-6-luna` 误判双开）；
  3. `WIRE>U2` 等穿体告警建议附带线段 `net` 名与两端坐标，防止小模型盲猜发散；
  4. `pi-coding-agent` 的 `!command` 鉴权硬编码 `10s` 超时，冷启动 `gcloud.cmd` 刷新过期 OAuth Token 会撞线（需改轻量直刷缓存脚本）；
  5. `T2` 图页重命名失败（实际页名仍为 `P1`），`AO3400A` 热预算裕量 `0°C`（贴边），且原板未留 `MH` 安装孔。
- **画面小瑕疵**：背面丝印副标题写了 **`NE555 TIMER / 6x LED BREATHING DRIVER`**，而实际选型为 CMOS **`LMC555CMX/NOPB`**；原理图 `P2` 上 `LED5`/`LED8` 略微偏下；未单附官方 PCB DRC 界面截图。

## 实拍与附件
- [`assets/屏幕截图 2026-12-30 095738.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20095738.png) — PCB 顶层 + 顶丝印 2D 实拍（6 颗 LED 环形排布 + `V1.0 2026-12` + `USB-C 5V IN`）
- [`assets/屏幕截图 2026-12-30 095848.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20095848.png) — PCB 底层 + 底丝印 2D 实拍（`SubQ Savant 1.5` 正弦呼吸波双框插画 + `V1.0 2026-12`）
- [`assets/屏幕截图 2026-12-30 095913.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20095913.png) — 原理图 P2（`LMC555` + RC 包络 + `AO3400A` + 6 路红色 LED + `J3` 测试针）
- [`assets/屏幕截图 2026-12-30 095939.png`](./assets/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-12-30%20095939.png) — 原理图 P1（`TYPE-C 6PIN` 双 `5.1kΩ` + `PESD5V0S1BLN` + `AO3401A` + `TP4057` + `SW1`）
- [`audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip`](./audit/eda-audit-bundle-555%E7%81%AF_hunaohuaban-1st-2026-12-30T02-12-20.zip) — 防篡改审计包（已排除数据手册 PDF）
- [`project/ProPrj_555灯_hunaohuaban-1st_2026-12-30.epro2`](./project/ProPrj_555%E7%81%AF_hunaohuaban-1st_2026-12-30.epro2) — 嘉立创 EDA 专业版工程备份（`253.8 KiB` / `259,881` B）

```bash
# 本地校验哈希链与完整性
bun run audit:bundle verify examples/case-02-breath-555/run-02-hunaohuaban-1st/audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip
bun run audit:bundle inspect examples/case-02-breath-555/run-02-hunaohuaban-1st/audit/eda-audit-bundle-555灯_hunaohuaban-1st-2026-12-30T02-12-20.zip
```
