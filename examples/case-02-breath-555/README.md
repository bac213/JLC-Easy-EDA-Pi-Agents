# Case 02：555 环形呼吸灯板（多厂商模型兼容测试）

> **定位**：**模型兼容与横评基准赛道**（同版本 + 同提示词 [`prompt.md`](./prompt.md)） · **赛事话题**：#嘉立创EDA AI生态热身赛

本用例固定使用同一份 **单节 3.7V 锂电池供电 + Type-C 充电 + 6 颗红色 LED 环形排布 555 呼吸灯板** 提示词，用来横测不同模型厂商、混合编排阵容在原理图选型验算、环形 PCB 摆件布线、丝印与 DRC 闭环上的真实兼容性与性价比。

## 实验批次总表

| 子目录 | 实验名称 | 模型阵容 | 平台 / 计费说明 | 会话 / 轮次 | Token（缓存命中） | 工具成功率 | 熔断 | 耗时 | 状态 |
|---|---|---|---|---|---|---|---|---|---|
| [`run-01-deepseek/`](./run-01-deepseek/) | **Run 01：DeepSeek 基线**（`555灯_DS`） | `minimax-cn-coding-plan/DeepSeek-Flash` + `opencode-go/deepseek-v4.1-flash`（7 轮） | Coding Plan 订阅（控制台显示 `\$0.0102` 为 `opencode-go` 计价） | `10` / `603` | `130.2M`（`97.5%`） | `91.5%` | `0` | `174m34s` | ✅ 4/4 工程考题通关（含截图 / 审计包 / `.epro2`；暴露的 `v28`/`v29` Bug 已在当前快照修复） |
| [`run-02-hunaohuaban-1st/`](./run-02-hunaohuaban-1st/) | **Run 02：第一届胡闹画板** | **10 岗 10 独立厂牌**（Grok 4.7 / Muse Ember 1.1 / Gemma 4 26B / SubQ Savant 1.5 / Step 5 / MiMo-V2.6-Flash / Intern-S2-Preview / Xing4.0 / Ling-3.0-flash / LongCat-2.5） | GCP 赠金 + 魔搭魔粒 + `opencode-go` | ⏳ 待跑 | — | — | — | — | 🚧 排班已就绪，待开跑 |

## 目录结构
```text
case-02-breath-555/
├── README.md                  # 本总览与跨批次对比表
├── prompt.md                  # 所有批次共用的固定提示词与 4 个隐含考题
├── run-01-deepseek/           # Run 01：DeepSeek 基线（555灯_DS）
└── run-02-hunaohuaban-1st/    # Run 02：第一届胡闹画板（10 岗 10 厂牌压测）
```
