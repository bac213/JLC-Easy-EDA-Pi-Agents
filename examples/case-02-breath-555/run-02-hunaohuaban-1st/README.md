# Run 02：第一届「胡闹画板」（10 岗 10 独立厂牌模型选型压测）

> **所属用例**：[`case-02-breath-555`](../)（模型兼容测试） · **共用提示词**：[`../prompt.md`](../prompt.md) · **状态**：🚧 配置已就绪，待开跑

## 实验目的
验证本平台 **无损串行工作流 + 按站拆角色 + 硬护栏底座（Rust 3D / MNA / 官方 DRC / 经验卡 / `cotGuard` / 本地 ONNX）** 的模型解耦能力：刻意 **零五大闭源主力**，给 10 个活跃岗位各塞一家完全不重样的厂商（共 10 家独立厂商），看「胡闹混编战队」能否同样画通一块真实可用、可验真的 555 环形呼吸灯板。

## 排班阵容（10 岗 = 10 家独立厂商，均已探活 `TOOL_YES`）

| # | 角色槽位 | 独立厂商 | 模型 ID | 探活实测（`32×32` 红图） | 渠道 |
|---:|---|---|---|---|---|
| 1 | `pcb_floorplan` | **SpaceXAI** | `xai/grok-4.7` | `TOOL_YES` + `Red` | Vertex `global`（赠金） |
| 2 | `pcb_review` | **Meta** | `muse-ember-1.1` | `TOOL_YES` + `Red`（带 `reasoning`） | `opencode-go` |
| 3 | `pcb_silkscreen` | **SubQ** | `subq-savant-1.5` | `TOOL_YES` + `Red` | `opencode-go-extra` |
| 4 | `pcb_layout` | **阶跃 StepFun** | `step-5` | `TOOL_YES` + `Red` | `opencode-go` |
| 5 | `script` | **小米 Xiaomi** | `mimo-v2.6-flash` | `TOOL_YES` + `Red` | `opencode-go` |
| 6 | `audit` | **上海 AI Lab（书生）** | `Shanghai_AI_Laboratory/Intern-S2-Preview` | `TOOL_YES` + `Red` | 魔搭（按次魔粒） |
| 7 | `selection` | **星辰 XingChen-AGI** | `XingChen-AGI/Xing4.0-29B-A4B` | `TOOL_YES`（纯文本） | 魔搭（按次魔粒） |
| 8 | `orchestrator` | **蚂蚁百灵 InclusionAI** | `inclusionAI/Ling-3.0-flash:auto` | `TOOL_YES`（纯文本） | 魔搭（按次魔粒） |
| 9 | `pcb_handoff` | **美团 LongCat** | `longcat-2.5` | `TOOL_YES`（纯文本，勿放看图站） | `opencode-go` |
| 10 | `general`（兜底） | **Google 开源 Gemma 4** | `google/gemma-4-26b-a4b-it-maas` | `TOOL_YES` + `Red` | Vertex `global`（赠金） |
| — | `library`（本例通常 0 轮） | *(复用任意)* | — | — | — |

## 实测结果（待跑完回填）
- 审计包：`audit/`（待导出）
- 实拍图：`assets/`（待放原理图 / PCB / DRC / 审计面板截图）
- 工程备份：`project/`（待放 `.epro2` / `.eprj3`）
