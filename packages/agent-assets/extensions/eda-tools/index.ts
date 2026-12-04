import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DAEMON_URL = (process.env.EDA_DAEMON_URL || "http://127.0.0.1:49620").replace(/\/+$/, "");
const AGENT_ROLE = (process.env.EDA_AGENT_ROLE || "general").trim().toLowerCase();

async function postJson(endpoint: string, body: Record<string, unknown>, timeoutMs = 25000): Promise<unknown> {
  const res = await fetch(`${DAEMON_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: res.ok, status: res.status, raw: text };
  }
}

function asTextResult(data: unknown, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    details: typeof data === "object" && data !== null ? data : { text },
    ...(isError ? { isError: true } : {}),
  };
}

export default function edaToolsExtension(pi: ExtensionAPI) {
  // 1. Read-only EDA bridge query (available to all roles)
  pi.registerTool({
    name: "eda_query",
    label: "EDA 只读查询",
    description:
      "只读调用嘉立创 EDA 专业版扩展 API（如 dmt_Project.getCurrentProjectInfo、sch_PrimitiveComponent.getAll、lib_Device.getByLcscIds 等）。严禁调用写方法。",
    parameters: Type.Object({
      method: Type.String({
        description: "EDA API 方法路径（不含前缀 eda.），例如 dmt_Project.getCurrentProjectInfo 或 sch_PrimitiveComponent.getAll",
      }),
      args: Type.Optional(
        Type.Array(Type.Any(), {
          description: "传给该 EDA API 方法的参数数组，默认为空数组 []",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const result = (await postJson("/api/eda/rpc", {
        mode: "query",
        role: AGENT_ROLE,
        method: params.method,
        args: params.args ?? [],
      })) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  // 2. Write EDA canvas mutations (script role ONLY)
  if (AGENT_ROLE === "script") {
    pi.registerTool({
      name: "eda_mutate",
      label: "EDA 画布写入",
      description:
        "按顺序执行一条或多条嘉立创 EDA 专业版写操作（放置器件、连线、网络标签、属性修改等）。仅脚本角色可用，必须严格遵循锁定的 circuit.yaml。",
      parameters: Type.Object({
        operations: Type.Array(
          Type.Object({
            method: Type.String({
              description: "EDA API 写方法路径（不含前缀 eda.），例如 sch_PrimitiveComponent.create",
            }),
            args: Type.Optional(
              Type.Array(Type.Any(), { description: "方法参数数组" }),
            ),
          }),
          { minItems: 1, description: "按顺序执行的写操作列表" },
        ),
      }),
      async execute(_toolCallId, params) {
        const result = (await postJson(
          "/api/eda/rpc",
          {
            mode: "mutate",
            role: AGENT_ROLE,
            operations: params.operations,
          },
          60000,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 3. LCSC + EDA fuzzy/exact parts search (selection & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "search_parts",
      label: "立创物料搜索",
      description:
        "模糊或精准搜索立创商城与嘉立创 EDA 器件库（支持型号、中文关键词、参数组合或 C 编号），返回实时库存、阶梯价、中文商品参数、是否有 EDA 现成封装与 C 编号。",
      parameters: Type.Object({
        query: Type.String({
          description: "搜索关键词，例如 'CD4066'、'555'、'3.3V LDO SOT-23' 或 'C54755'",
        }),
        limit: Type.Optional(
          Type.Number({
            description: "返回候选数量，默认 6，最多 12",
            minimum: 1,
            maximum: 12,
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const result = (await postJson("/api/parts/search", {
          query: params.query,
          limit: params.limit ?? 6,
        })) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 4. Fetch official PDF datasheet by C-number (selection & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "fetch_datasheet",
      label: "下载芯片 PDF 手册",
      description:
        "根据立创 C 编号（如 C54755）精准下载官方 PDF 数据手册到当前项目的 .eda-agent/datasheets/ 目录并返回本地路径，供 PDF 阅读工具按页精读。",
      parameters: Type.Object({
        lcsc_id: Type.String({
          description: "立创商城商品 C 编号，例如 C54755",
        }),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/parts/datasheet",
          {
            lcsc_id: params.lcsc_id,
            cwd: ctx.cwd,
          },
          30000,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 5. Update global plan.yaml + plan.md (orchestrator ONLY)
  if (AGENT_ROLE === "orchestrator") {
    pi.registerTool({
      name: "update_plan",
      label: "更新项目计划 (plan.yaml + plan.md)",
      description:
        "校验并落盘当前项目的任务门控表 .eda-agent/plan.yaml 和人类可读说明 .eda-agent/plan.md。",
      parameters: Type.Object({
        plan_yaml: Type.String({
          description: "符合 PlanYamlSchema 的完整 YAML 1.2 文本（含 project / version / tasks）",
        }),
        plan_md: Type.Optional(
          Type.String({
            description: "同步更新给人和下游 Agent 阅读的 Markdown 总体架构与拆分说明",
          }),
        ),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const result = (await postJson("/api/workflow/plan", {
          cwd: ctx.cwd,
          plan_yaml: params.plan_yaml,
          plan_md: params.plan_md,
        })) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 6. Submit module artifact (selection & script)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "script") {
    pi.registerTool({
      name: "submit_artifact",
      label: "提交模块产物",
      description:
        AGENT_ROLE === "selection"
          ? "选型完成后，校验并落盘 modules/<task_id>/circuit.yaml 与 design.md，同时把任务状态更新为 selection_review。"
          : "脚本绘制并回读自检完成后，将验收结论写入 modules/<task_id>/design.md，同时把任务状态更新为 completed。",
      parameters: Type.Object({
        task_id: Type.String({ description: "任务 ID，例如 T1-power" }),
        summary: Type.String({ description: "简明交付/自检摘要" }),
        circuit_yaml: Type.Optional(
          Type.String({
            description: "选型角色必填：符合 CircuitYamlSchema 的完整 YAML 1.2 文本",
          }),
        ),
        design_md: Type.Optional(
          Type.String({
            description: "选型角色推荐填写：给人与下游 Agent 阅读的 Markdown 选型依据、手册页码摘录与注意事项",
          }),
        ),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const result = (await postJson("/api/workflow/artifact", {
          cwd: ctx.cwd,
          task_id: params.task_id,
          role: AGENT_ROLE,
          circuit_yaml: params.circuit_yaml,
          design_md: params.design_md,
          summary: params.summary,
        })) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 7. Interactive user decision card (supports single or multiple questions + final confirmation & notes)
  const CUSTOM_OPTION_RE = /^(其他|其它|other)\s*([（(].*[）)])?$/i;

  pi.registerTool({
    name: "ask_user",
    label: "请求用户决策",
    description:
      "当发现上游计划冲突、芯片停产/无封装、引脚不一致或需要用户拍板关键设计取舍时，弹出非阻塞决策卡片请用户拍板（支持一次提出多个问题，支持单选/多选，并在最后由用户补充说明后统一确认提交）。有多个待决问题时请务必用 questions 数组一次提出，不要把多个问题混在同一个选项列表里。",
    parameters: Type.Object({
      title: Type.Optional(
        Type.String({
          description: "整体决策卡片标题（例如 'QSD_LO 页 3 个关键设计点拍板'）；单题模式时作为问题标题",
        }),
      ),
      questions: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Optional(Type.String({ description: "可选问题标识，如 q1 / adc_domain" })),
            question: Type.String({ description: "具体问题描述" }),
            options: Type.Array(Type.String(), {
              minItems: 1,
              description: "该问题的候选方案列表（系统会自动提供自定义输入与最终补充说明，无需手写“其他”）",
            }),
            multi_select: Type.Optional(
              Type.Boolean({ description: "是否允许多选，默认 false（单选）" }),
            ),
            allow_custom: Type.Optional(
              Type.Boolean({ description: "是否允许自定义输入，默认 true" }),
            ),
          }),
          {
            minItems: 1,
            description: "一次提出 1 个或多个问题（推荐使用）",
          },
        ),
      ),
      options: Type.Optional(
        Type.Array(Type.String(), {
          minItems: 1,
          description: "单题兼容字段：未传 questions 时，配合 title 提供候选方案列表",
        }),
      ),
      multi_select: Type.Optional(
        Type.Boolean({ description: "单题兼容字段：是否允许多选，默认 false" }),
      ),
      allow_custom: Type.Optional(
        Type.Boolean({ description: "单题兼容字段：是否允许自定义输入，默认 true" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        return asTextResult(
          { ok: false, error: "当前会话无交互 UI，请在回复文本中直接向用户列出问题与选项等待回复。" },
          true,
        );
      }

      type NormalizedQuestion = {
        id: string;
        question: string;
        options: string[];
        multi_select: boolean;
        allow_custom: boolean;
      };

      const cleanOptions = (rawOpts: string[]) => {
        const filtered = rawOpts.map((o) => o.trim()).filter((o) => o && !CUSTOM_OPTION_RE.test(o));
        return filtered.length > 0 ? filtered : rawOpts.map((o) => o.trim()).filter(Boolean);
      };

      const questions: NormalizedQuestion[] = [];
      if (Array.isArray(params.questions) && params.questions.length > 0) {
        params.questions.forEach((q, idx) => {
          const opts = cleanOptions(q.options ?? []);
          if (!q.question?.trim() || opts.length === 0) return;
          questions.push({
            id: q.id?.trim() || `q${idx + 1}`,
            question: q.question.trim(),
            options: opts,
            multi_select: Boolean(q.multi_select),
            allow_custom: q.allow_custom !== false,
          });
        });
      } else if (Array.isArray(params.options) && params.options.length > 0) {
        const opts = cleanOptions(params.options);
        if (opts.length > 0) {
          questions.push({
            id: "q1",
            question: params.title?.trim() || "请确认以下方案",
            options: opts,
            multi_select: Boolean(params.multi_select),
            allow_custom: params.allow_custom !== false,
          });
        }
      }

      if (questions.length === 0) {
        return asTextResult(
          { ok: false, error: "ask_user 参数无效：请提供非空的 questions 数组或 title + options。" },
          true,
        );
      }

      const cardTitle =
        params.title?.trim() ||
        (questions.length === 1 ? questions[0].question : `有 ${questions.length} 个问题需要你拍板`);

      // Pinion UI structured multi-question + confirmation card via ctx.ui.editor
      if (process.env.EDA_ASK_USER_BATCH === "1") {
        const payload = JSON.stringify({
          __eda_ask_user_v1: true,
          title: cardTitle,
          questions,
        });
        const raw = await ctx.ui.editor(cardTitle, payload);
        if (raw === undefined) {
          return asTextResult({
            ok: true,
            cancelled: true,
            answers: [],
            answer: null,
            note: "",
          });
        }
        try {
          const parsed = JSON.parse(raw) as {
            answers?: Array<{
              id: string;
              question: string;
              selected: string[];
              custom?: string;
            }>;
            note?: string;
          };
          const answers = Array.isArray(parsed.answers) ? parsed.answers : [];
          const note = typeof parsed.note === "string" ? parsed.note.trim() : "";

          if (questions.length === 1 && answers.length === 1) {
            const first = answers[0];
            const values = [...(first.selected ?? []), ...(first.custom ? [first.custom] : [])];
            return asTextResult({
              ok: true,
              cancelled: false,
              custom: Boolean(first.custom),
              answer: questions[0].multi_select ? values : (values[0] ?? ""),
              answers,
              ...(note ? { note } : {}),
            });
          }

          return asTextResult({
            ok: true,
            cancelled: false,
            answers,
            ...(note ? { note } : {}),
          });
        } catch {
          return asTextResult({
            ok: true,
            cancelled: false,
            answer: raw,
            answers: [{ id: questions[0].id, question: questions[0].question, selected: [], custom: raw }],
          });
        }
      }

      // Fallback for plain TUI/CLI without Pinion UI: sequential select + optional note
      const CUSTOM_LABEL = "其他（自定义输入...）";
      const answers: Array<{ id: string; question: string; selected: string[]; custom?: string }> = [];
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const prefix = questions.length > 1 ? `[${i + 1}/${questions.length}] ` : "";
        const list = q.allow_custom ? [...q.options, CUSTOM_LABEL] : q.options;
        const selected = await ctx.ui.select(`${prefix}${q.question}`, list);
        if (selected === undefined) {
          return asTextResult({ ok: true, cancelled: true, answers, answer: null });
        }
        if (selected === CUSTOM_LABEL) {
          const custom = await ctx.ui.input(`${prefix}${q.question}`, "请输入你的决定或修改要求...");
          if (custom === undefined) {
            return asTextResult({ ok: true, cancelled: true, answers, answer: null });
          }
          answers.push({ id: q.id, question: q.question, selected: [], custom });
        } else {
          answers.push({ id: q.id, question: q.question, selected: [selected] });
        }
      }

      const noteInput = await ctx.ui.input("补充说明（可选，直接回车跳过）", "补充额外约束、参数要求或备注...");
      const note = typeof noteInput === "string" ? noteInput.trim() : "";

      if (questions.length === 1) {
        const first = answers[0];
        return asTextResult({
          ok: true,
          cancelled: false,
          custom: Boolean(first.custom),
          answer: first.custom ?? first.selected[0] ?? "",
          answers,
          ...(note ? { note } : {}),
        });
      }

      return asTextResult({
        ok: true,
        cancelled: false,
        answers,
        ...(note ? { note } : {}),
      });
    },
  });
}
