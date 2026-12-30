# Case 02：555 环形呼吸灯板（统一提示词的厂商兼容测试集）

> **定位**：**统一提示词的模型与厂商兼容测试集**（同提示词 [`prompt.md`](./prompt.md)） · **赛事话题**：`#嘉立创EDA AI生态热身赛`
> **版本与重测说明**：各批次均绑定当时实测的代码快照与原始防篡改审计包；**随着平台版本更新，本测试集可能重新回归重测**。

本用例固定使用同一份 **单节 3.7V 锂电池供电 + Type-C 充电 + 6 颗红色 LED 环形排布 555 呼吸灯板** 提示词，用来验证平台对不同模型厂商、混合编排阵容在原理图选型验算、环形 PCB 摆件布线、丝印与 DRC 闭环上的真实兼容性与性价比。

## 实验批次总表

| 子目录 | 实验名称 | 测试版本（快照） | 模型阵容 | 平台 / 计费说明 | 会话 / 轮次 | Token（缓存命中） | 工具成功率 | 熔断 | 耗时 | 状态 |
|---|---|---|---|---|---|---|---|---|---|---|
| [`run-01-deepseek/`](./run-01-deepseek/) | **Run 01：DeepSeek 基线**（`555灯_DS`） | `v0.3.2-rc.3`（`242f51d`） | `minimax-cn-coding-plan/DeepSeek-Flash` + `opencode-go/deepseek-v4.1-flash`（7 轮） | Coding Plan 订阅（控制台显示 `\$0.0102` 为 `opencode-go` 计价） | `10` / `603` | `130.2M`（`97.5%`） | `91.5%` | `0` | `174m34s` | ✅ 4/4 工程考题通关（含截图 / 审计包 / `.epro2`；暴露的 `v28`/`v29` Bug 已在后续快照修复） |
| [`run-02-hunaohuaban-1st/`](./run-02-hunaohuaban-1st/) | **Run 02：第一届胡闹画板** | `v0.3.2-rc.3+`（`d977932`，含 `v28`/`v29`） | **12 模型 / 12 独立厂商接力**（零五大闭源开局） | 混合计价（已计价 **`\$6.3920`** + 魔粒 + 未计价 `opencode-go-extra`） | `12` / `518` | `50.3M`（`89.5%`，较基线 **`-61.4%`**） | **`94.6%`** | `5` | `189m45s` | ✅ 已导审计包（`sch_drc: PASS` · PCB `detailed_drc: 0/0` · 终审 `needs_fix`；丝印 **`92.0%`**） |

## 已接入厂商与模型实测情况（`13` 家独立厂商实际跑板）

> **统计口径**：仅计入在 `Case 02` 真实跑板过程中实际发出请求的独立模型厂商（Run 01 **`DeepSeek`** + Run 02 **`12` 家独立厂商** = **`13` 家**；待命未触发的美团 `LongCat` 与重复厂商的 `Gemma 4` 单独列于表尾，不计入总数）。

| # | 厂商（归属） | 模型 ID（接入渠道） | 批次 / 岗位 | 接入与完赛情况 | 关键实测表现 |
|---:|---|---|---|---|---|
| 1 | **DeepSeek** | `DeepSeek-Flash`（`minimax-cn-coding-plan`）<br/>`deepseek-v4.1-flash`（`opencode-go`） | Run 01 · 全站基线 | ✅ 完赛通关 | `603` 轮 / `130.2M`（缓存 `97.5%`）/ 工具 `91.5%` / `0` 熔断 |
| 2 | **OpenAI** | `gpt-6-luna`（`opencode-go`） | Run 02 · `orchestrator` 替补 | ✅ 救火完赛 | `32` 轮 / `100.0%` 工具成功率 / 均 `7.4s` / `\$0.0745`（曾误判双开后自愈） |
| 3 | **Google** | `gemini-robotics-er-2-preview`（`google-vertex`） | Run 02 · `pcb_floorplan` 替补 | ✅ 跨界完赛 | 具身空间推理模型 `96` 轮 / 均 **`5.6s`** / `0` 报错，直干到官方 PCB `detailed_drc: 0/0`（`\$4.0813`） |
| 4 | **Meta** | `muse-ember-1.1`（`opencode-go`） | Run 02 · `pcb_review` 首发 | ✅ 一竿子到底 | `15` 轮 / **`100.0%`（`21` 次）** / 均 **`4.0s`** / 仅 **`\$0.0111`**，揪出 `10` 条真实约束违反 + `1` 处检测器误判 |
| 5 | **Mistral** | `mistral-5-nano`（`mistral`） | Run 02 · `selection` 替补 | ✅ 救火完赛 | `85` 轮 / `14.7M` / 缓存 **`96.5%`** / 均 `9.3s` / `\$0.2689` |
| 6 | **xAI** | `xai/grok-4.7`（`vertex-xai`） | Run 02 · `audit` 替补 / `pcb_floorplan` 首发 | ⚠️ 半程限流切换 | 接手完成交接建档；PCB 站撞 `gcloud` `10s` 刷新超时 + `429 RESOURCE_EXHAUSTED`（`30` 轮 / `\$1.1125`） |
| 7 | **腾讯混元**（Tencent） | `hy4-flash`（`opencode-go`） | Run 02 · `script` 替补 | ✅ 救火完赛 | `41` 轮 / `2.7M` 搞定 `T2` `27/27` 器件，仅 **`\$0.0357`** |
| 8 | **阶跃星辰**（StepFun） | `step-5`（`opencode-go`） | Run 02 · `pcb_layout` 首发 | ✅ 一竿子到底 | `2` 会话 / `43` 轮 / 工具 `91.7%` / `\$0.6803` |
| 9 | **Subquadratic**（SubQ） | `subq-savant-1.5`（`opencode-go-extra` → `opencode-go`） | Run 02 · `pcb_silkscreen` 首发 | ✅ 过丝印 DFM | 双渠道合计 `87` 轮 / 丝印 **`92.0%`**（`silk_revision=3`），绘出背面正弦呼吸波双框插画 |
| 10 | **小米**（Xiaomi） | `mimo-v2.6-flash`（`opencode-go`） | Run 02 · `script` 首发 | ❌ 熔断出局 | `56` 轮 / 均 `76.0s` / `WIRE>U2` 思考 360s 熔断（`\$0.0751`），由混元接手 |
| 11 | **上海 AI Lab** | `Intern-S2-Preview`（`modelscope`） | Run 02 · `audit` 首发 | ❌ 末步超时 | `22` 轮成功反杀 `SW1` 误判与 `CC1/CC2`，最后 `eda_pcb_save_brief` 超时（魔粒计次） |
| 12 | **蚂蚁百灵**（inclusionAI） | `Ling-3.0-flash:auto`（`modelscope`） | Run 02 · `orchestrator` 首发 | ❌ 首派上下文告急 | `8` 轮 / `467k` / 均 `10.2s`（魔粒计次），换 `gpt-6-luna` 接手 |
| 13 | **中国电信星辰**（XingChen-AGI） | `Xing4.0-29B-A4B`（`modelscope`） | Run 02 · `selection` 首发 | ❌ 2 轮卡死 | `3` 轮 / `49.5k` / 均 `131.3s`（魔粒计次），换 `mistral-5-nano` 接手 |

*待命未触发（未计入 13 家总数）*：美团 `opencode-go/longcat-2.5`（遗留兼容槽 `pcb_handoff`，探活实测纯文本、勿放看图站）；Google `gemma-4-26b-a4b-it-maas`（`general`/`library`，本例全立创官方库零触发）。

## 目录结构
```text
case-02-breath-555/
├── README.md                  # 本总览、跨批次对比与 13 家厂商接入明细
├── prompt.md                  # 所有批次共用的固定提示词与 4 个隐含考题
├── run-01-deepseek/           # Run 01：DeepSeek 基线（555灯_DS）
└── run-02-hunaohuaban-1st/    # Run 02：第一届胡闹画板（12 模型 / 12 独立厂商接力）
```
