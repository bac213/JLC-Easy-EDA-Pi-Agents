# 实测用例与复现包（`examples/`）

> **参赛赛道**：嘉立创 EDA AI 驱动硬件开发工具生态热身赛 · **AI Agent 赛道** · `#嘉立创EDA AI生态热身赛`

本目录用于存放**可复现、可核验**的实测工程案例。每个案例统一按以下结构收纳，确保评委可直接查阅输入、结果与防篡改操作台账：

```text
examples/
├── README.md                  # 本索引与汇总表
└── case-XX-<slug>/
    ├── README.md              # 案例卡片（模型、耗时、Token、费用、DRC/DFM、结论与边界）
    ├── prompt.md              # 原始输入需求（可复现）
    ├── assets/                # 原理图/PCB/CAM 色块/官方 DRC 截图与演示动图（控制单图体积）
    ├── audit/                 # 脱敏导出的 audit-bundle.zip（含 SHA256SUMS + ops-ledger 哈希链）
    └── project/               # 脱敏后的 .eprj3 / circuit.yaml 等工程产物（注意版权归属）
```

## 三大测试集总览

> **版本与重测说明**：每条记录均标注**当时实测的代码版本快照**与原始防篡改审计包（不事后涂改历史结果）；**随着平台版本更新，各测试集均可能重新回归重测**。

| 测试集区 | 编号 / 批次 | 测试版本（快照） | 案例说明 | 规模 / 层数 | 阶段 | 使用模型 | 耗时 / 费用 | 验收状态 |
|---|---|---|---|---|---|---|---|---|
| **Case 01 区**<br/>极限压测集 | [`case-01-rk3399`](./case-01-rk3399/) | `v0.3.2-rc.2 → rc.3`<br/>`f31217f`（后续已修 `v23`~`v26`） | NanoPi NEO4（RK3399）22 页原理图复刻压测 | 26 模块 / 26 页（493 器件 / 517 网络） | 仅原理图（含 `T2` 返工） | 双轻量 Flash：`deepseek-v4.1-flash` + `mistral-5-flash` | `531m57s` / API 计价 `\$11.90`（常规 Plan `~15%` 或更低，缓存 `95.6%`） | ✅ `0` DRC 错误（附哈希链审计包） |
| **Case 02 区**<br/>统一提示词的<br/>厂商兼容测试集 | [`case-02-breath-555`](./case-02-breath-555/)<br/>`run-01-deepseek` | `v0.3.2-rc.3`<br/>`242f51d`（后续已修 `v28`/`v29`） | 555 环形呼吸灯基线（共用 [`prompt.md`](./case-02-breath-555/prompt.md)） | 2 层 `50×30~40mm`（6 颗 LED 环形排布） | 原理图 + PCB 全流程 | `DeepSeek-Flash` 基线（+ `opencode-go` 初始 7 轮） | `174m34s` / `130.2M`（`97.5%` 缓存） | ✅ `4/4` 考题通关（附审计包与 `.epro2`） |
| **Case 02 区**<br/>统一提示词的<br/>厂商兼容测试集 | [`case-02-breath-555`](./case-02-breath-555/)<br/>`run-02-hunaohuaban-1st` | `v0.3.2-rc.3+`<br/>`d977932`（含 `v28`/`v29` 修复） | 555 环形呼吸灯 · 第一届胡闹画板（同提示词） | 同上 | 原理图 + PCB 全流程 | **12 模型 / 12 独立厂商接力**（零五大闭源开局；两批累计 **`13` 家**） | `189m45s` / `50.3M`（`-61.4%`）/ 已计价 `\$6.39` | ✅ `sch_drc: PASS` / PCB `detailed_drc: 0/0` / 终审 `needs_fix` 诚实留档 |
| **Case 03 区**<br/>实战任务集 | [`case-03-seal-detector`](./case-03-seal-detector/)<br/>`run-01-deepseek` | `v0.3.2-rc.4`<br/>`5e2f445`（含 `v30`–`v33`） | 消费电子低功耗密封检测提示装置（气压 + **13.56MHz 外圈 NFC 线圈与禁铺铜** + 霍尔 + 压电蜂鸣 + 2.4G 预留 + AAA/纽扣双座） | 2 层双面贴装 | 原理图 + PCB + 丝印 + 3 次热区返工 | `DeepSeek-Flash` + `deepseek-v4.1-flash` + `MiniMax-M4`（Advisor） | `723m40s` / `615.7M`（`97.7%` 缓存）/ 已计价 `\$5.72`* | ✅ `sch_drc: PASS` · `ratlines: 0` · `detailed_drc: 0/0` · `dfm: PASS` · 丝印 **`98.5%`**（`sim: FAIL 3b/5w` 如实留档） |

## 安全与版权检查清单（合入前必看）
- **零密钥 / 零本机路径**：导出 `audit-bundle.zip` 前确认已脱敏（自动脱敏 API Key / `opsLedger` 敏感字段，人工再核查截图与 `README.md` 无个人路径）。
- **第三方图纸版权**：如基于开源硬件 PDF 复刻（如 Case 01），请先核实原图纸许可证并在对应案例 `README.md` 写明来源与归属；若许可证不允许再分发原 PDF，仅保留链接或出处说明，不提交原 PDF。
- **体积控制**：录屏原始 MP4 请勿提交进 Git（放 B站/Release 附件或外链）；`assets/` 仅放压缩后的 PNG/GIF。
