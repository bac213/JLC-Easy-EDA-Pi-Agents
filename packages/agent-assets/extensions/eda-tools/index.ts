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

  // 7. Interactive user decision dialog via Pi RPC native ctx.ui.select / ctx.ui.input
  pi.registerTool({
    name: "ask_user",
    label: "请求用户决策",
    description:
      "当发现上游计划冲突、芯片停产/无封装、引脚不一致或需要用户拍板关键设计取舍时，直接弹出交互选项框请用户决策（不绕回主会话转述）。",
    parameters: Type.Object({
      title: Type.String({ description: "决策弹窗标题，简明扼要说明冲突或问题" }),
      options: Type.Array(Type.String(), {
        minItems: 1,
        description: "供用户点选的候选方案列表（每项简述方案及影响）",
      }),
      allow_custom: Type.Optional(
        Type.Boolean({ description: "是否允许用户输入自定义方案，默认 true" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        return asTextResult(
          { ok: false, error: "当前会话无交互 UI，请在回复文本中直接向用户列出选项等待回复。" },
          true,
        );
      }
      const CUSTOM_LABEL = "其他（自定义输入...）";
      const list =
        params.allow_custom === false ? params.options : [...params.options, CUSTOM_LABEL];
      const selected = await ctx.ui.select(params.title, list);
      if (selected === undefined) {
        return asTextResult({ ok: true, cancelled: true, answer: null });
      }
      if (selected === CUSTOM_LABEL) {
        const custom = await ctx.ui.input(params.title, "请输入你的决定或修改要求...");
        if (custom === undefined) {
          return asTextResult({ ok: true, cancelled: true, answer: null });
        }
        return asTextResult({ ok: true, cancelled: false, custom: true, answer: custom });
      }
      return asTextResult({ ok: true, cancelled: false, custom: false, answer: selected });
    },
  });
}
