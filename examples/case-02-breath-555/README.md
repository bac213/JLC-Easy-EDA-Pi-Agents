# Case 02：555 环形呼吸灯板（多厂商模型兼容测试）

> **定位**：**模型兼容与横评基准赛道**（同版本 + 同提示词 [`prompt.md`](./prompt.md)） · **赛事话题**：#嘉立创EDA AI生态热身赛

本用例固定使用同一份 **单节 3.7V 锂电池供电 + Type-C 充电 + 6 颗红色 LED 环形排布 555 呼吸灯板** 提示词，用来横测不同模型厂商、混合编排阵容在原理图选型验算、环形 PCB 摆件布线、丝印与 DRC 闭环上的真实兼容性与性价比。

## 实验批次总表

| 子目录 | 实验名称 | 模型阵容 | 平台 / 计费说明 | 会话 / 轮次 | Token（缓存命中） | 工具成功率 | 熔断 | 耗时 | 状态 |
|---|---|---|---|---|---|---|---|---|---|
| [`run-01-deepseek/`](./run-01-deepseek/) | **Run 01：DeepSeek 基线**（`555灯_DS`） | `minimax-cn-coding-plan/DeepSeek-Flash` + `opencode-go/deepseek-v4.1-flash`（7 轮） | Coding Plan 订阅（控制台显示 `\$0.0102` 为 `opencode-go` 计价） | `10` / `603` | `130.2M`（`97.5%`） | `91.5%` | `0` | `174m34s` | ✅ 4/4 工程考题通关（含截图 / 审计包 / `.epro2`；暴露的 `v28`/`v29` Bug 已在当前快照修复） |
| [`run-02-hunaohuaban-1st/`](./run-02-hunaohuaban-1st/) | **Run 02：第一届胡闹画板** | **12 模型 / 11 独立厂牌接力**（Mistral 5 Nano / Hy4.1f / GPT-6 Luna / Gemini Robotics-ER 2 / Step 5 / Muse Ember 1.1 / SubQ Savant 1.5 / Grok 4.7 / 书生 / 小米 / 百灵 / 星辰） | 混合计价（已计价 **`\$6.3920`** + 魔粒 + 未计价 `opencode-go-extra`） | `12` / `518` | `50.3M`（`89.5%`，较基线 **`-61.4%`**） | **`94.6%`** | `5` | `189m45s` | ✅ 已导审计包（`sch_drc: PASS` · PCB `detailed_drc: 0/0` · 终审 `needs_fix`；丝印 **`92.0%`**） |

## 目录结构
```text
case-02-breath-555/
├── README.md                  # 本总览与跨批次对比表
├── prompt.md                  # 所有批次共用的固定提示词与 4 个隐含考题
├── run-01-deepseek/           # Run 01：DeepSeek 基线（555灯_DS）
└── run-02-hunaohuaban-1st/    # Run 02：第一届胡闹画板（10 岗 10 厂牌压测）
```
