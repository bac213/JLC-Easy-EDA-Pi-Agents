import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import { slimUpdatePlanResult } from "../interactiveSlim";
import {
  type EdaToolEnv,
  type EdaToolRuntime,
  CUSTOM_OPTION_RE,
  asTextResult,
  raceWithAbort,
} from "./runtime";

export const edaSyncModuleBlueprintParams = Type.Object({
  task_id: Type.String({
    description: "必填：已有模块任务 ID（对应 .eda-agent/modules/<task_id>/circuit.yaml），如 'T7-soc-rk3399'",
  }),
  patch: Type.Optional(
    Type.Object(
      {
        ports_rename: Type.Optional(
          Type.Record(Type.String(), Type.String(), {
            description: "重命名端口（oldName -> newName；若 nets_rename 未覆盖同名网，会自动同步重命名对应 nets 键）",
          }),
        ),
        ports_upsert: Type.Optional(
          Type.Array(
            Type.Object({
              name: Type.String(),
              dir: Type.Optional(
                Type.Union([
                  Type.Literal("in"),
                  Type.Literal("out"),
                  Type.Literal("inout"),
                  Type.Literal("power"),
                ]),
              ),
              spec: Type.Optional(Type.String()),
            }),
            { description: "更新已有端口的 dir/spec，或追加新端口" },
          ),
        ),
        ports_delete: Type.Optional(
          Type.Array(Type.String(), { description: "删除已改为 NC 或不再存在的端口名列表" }),
        ),
        nets_rename: Type.Optional(
          Type.Record(Type.String(), Type.String(), { description: "重命名 nets 键（oldNet -> newNet）" }),
        ),
        nets_upsert: Type.Optional(
          Type.Record(Type.String(), Type.Array(Type.String()), {
            description: "更新或新增 nets 条目（netName -> ['U1.AB12', ...]）",
          }),
        ),
        nets_delete: Type.Optional(
          Type.Array(Type.String(), { description: "删除已改 NC 或作废的 nets 键列表" }),
        ),
        add_plan_changes: Type.Optional(
          Type.Array(Type.String(), { description: "向 plan_changes 追加审计修正/文档对齐备注" }),
        ),
        component_notes: Type.Optional(
          Type.Record(Type.String(), Type.String(), {
            description: "仅更新器件的非 BOM 注释字段 note（ref -> note，绝不触碰 BOM 字段）",
          }),
        ),
      },
      {
        description:
          "推荐用于大型模块（如 RK3399 SoC）：结构化增量补丁，精准同步 ports / nets / plan_changes / component_notes 而无需重吐整份几百行 YAML",
      },
    ),
  ),
  circuit_yaml: Type.Optional(
    Type.String({
      description:
        "可选：完整替换后的 CircuitYamlSchema YAML 1.2 文本（与 patch 二选一；audit 角色下服务端强制校验 BOM 器件 100% 不变，禁止增删件或改 part/value/lcsc/pkg/dnp/UUID）",
    }),
  ),
  summary: Type.Optional(
    Type.String({ description: "简明同步说明（如 '同步 T7 改名/电源归属/NC 归一化'）" }),
  ),
});

export async function executeEdaSyncModuleBlueprint(
  rt: EdaToolRuntime,
  params: Static<typeof edaSyncModuleBlueprintParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/workflow/module/sync-blueprint",
    {
      cwd: ctx.cwd,
      task_id: params.task_id,
      role: rt.env.agentRole,
      ...(params.patch !== undefined ? { patch: params.patch } : {}),
      ...(params.circuit_yaml !== undefined ? { circuit_yaml: params.circuit_yaml } : {}),
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
    },
    25000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaEcoPinSwapParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("list"),
      Type.Literal("inspect"),
      Type.Literal("apply_blueprint"),
      Type.Literal("apply_schematic"),
      Type.Literal("sync_to_pcb"),
      Type.Literal("verify_pcb"),
    ],
    {
      description:
        "PCB↔SCH 等价引脚/排阻通道交换 ECO 操作（严格角色隔离）：list/inspect（查看提案与引脚映射）；apply_blueprint（仅 SCH 编排/audit：BOM 不可变同步 circuit.yaml）；apply_schematic（仅负责该页的 script/audit：在原理图页原子互换独立网络标号/端口，遇直连硬线自动零修改保护并输出 sch_handoff_brief 供脚本改线）；sync_to_pcb（仅 PCB 编排：通过官方 importChanges 从原理图导入同步 PCB 并逐脚复验）；verify_pcb（只读核验 PCB 焊盘网表）。PCB 编排发起换脚请走 subsession(action='request_sch_eco', eco_id=...)",
    },
  ),
  eco_id: Type.Optional(
    Type.String({
      description: "inspect / apply_blueprint / apply_schematic / sync_to_pcb / verify_pcb 必填：由 analyze.pin_swap_candidates 生成的 eco_id",
    }),
  ),
  target_page: Type.Optional(
    Type.String({
      description: "apply_schematic 可选：目标原理图页名称（如 P5_Time_Display），省略时操作当前打开的原理图页",
    }),
  ),
  dry_run: Type.Optional(
    Type.Boolean({
      description: "apply_schematic 可选：设为 true 仅预检所有待换引脚是否为独立可交换标签/端口，不写原理图",
    }),
  ),
  schematic_uuid: Type.Optional(
    Type.String({ description: "sync_to_pcb 可选：显式原理图 UUID，省略时自动从当前板反查" }),
  ),
  force: Type.Optional(
    Type.Boolean({ description: "sync_to_pcb 可选：传给 importChanges 的 force 参数，默认 true" }),
  ),
  session: Type.Optional(Type.String({ description: "sync_to_pcb / verify_pcb 可选：PCB 会话 ID" })),
});

export async function executeEdaEcoPinSwap(
  rt: EdaToolRuntime,
  params: Static<typeof edaEcoPinSwapParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const timeoutMs =
    params.action === "apply_schematic" || params.action === "sync_to_pcb" ? 60000 : 25000;
  const result = (await rt.postJson(
    "/api/workflow/eco/pin-swap",
    {
      cwd: ctx.cwd,
      ...params,
    },
    timeoutMs,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const updatePlanParams = Type.Object({
  plan_yaml: Type.String({
    description: "符合 PlanYamlSchema 的完整 YAML 1.2 文本（含 project / version / tasks）",
  }),
  plan_md: Type.Optional(
    Type.String({
      description: "同步更新给人和下游 Agent 阅读的 Markdown 总体架构与拆分说明",
    }),
  ),
});

export async function executeUpdatePlan(
  rt: EdaToolRuntime,
  params: Static<typeof updatePlanParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/workflow/plan",
    {
      cwd: ctx.cwd,
      plan_yaml: params.plan_yaml,
      plan_md: params.plan_md,
    },
    25000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const slim = slimUpdatePlanResult(result);
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export function buildSubsessionParams(env: EdaToolEnv) {
  return Type.Object({
    action:
      env.agentRole === "pcb_floorplan"
        ? Type.Union(
            [
              Type.Literal("dispatch"),
              Type.Literal("request_sch_eco"),
              Type.Literal("status"),
              Type.Literal("message"),
              Type.Literal("close"),
            ],
            {
              description:
                "操作类型：dispatch（派发 pcb_layout / pcb_review / pcb_silkscreen 或缺失 brief 时的 project audit）、request_sch_eco（将 analyze.pin_swap_candidates 生成的等价换脚 ECO 工单投递给同工程顶层 SCH 编排，由其同步蓝图并唤醒原负责脚本返工，完工后自动回调唤醒你执行 sync_to_pcb）、status（查子会话进度与回执，默认隐藏已关闭子会话）、message（向直属子会话发返工/跟进指令）、close（归档/关闭废弃或已完成子会话，避免污染列表）",
            },
          )
        : env.agentRole === "orchestrator"
          ? Type.Union(
              [
                Type.Literal("dispatch"),
                Type.Literal("handoff_to_pcb"),
                Type.Literal("complete_sch_eco"),
                Type.Literal("status"),
                Type.Literal("message"),
                Type.Literal("lock"),
                Type.Literal("close"),
              ],
              {
                description:
                  "操作类型：dispatch（派发子会话）、handoff_to_pcb（SCH 交棒 PCB：在 PCB 分组下新建独立顶层 PCB 编排主会话，SCH 编排随后退场）、complete_sch_eco（等价换脚 ECO 的原负责脚本返工验收完工后，自动回调唤醒等待中的 PCB 编排执行 sync_to_pcb 官方原理图导入同步）、status（查子会话进度与回执）、message（向直属子会话发返工/跟进指令）、lock（SCH 验收锁定选型）、close（归档/关闭废弃子会话）",
              },
            )
          : Type.Union(
              [
                Type.Literal("dispatch"),
                Type.Literal("handoff_to_pcb"),
                Type.Literal("request_sch_eco"),
                Type.Literal("complete_sch_eco"),
                Type.Literal("status"),
                Type.Literal("message"),
                Type.Literal("lock"),
                Type.Literal("close"),
              ],
              {
                description:
                  "操作类型：dispatch（派发子会话）、handoff_to_pcb（SCH 交棒 PCB）、request_sch_eco（PCB 向 SCH 编排发起等价换脚 ECO）、complete_sch_eco（SCH 编排向 PCB 编排回调 ECO 完工）、status（查子会话进度与回执）、message（向直属子会话发返工/跟进指令）、lock（SCH 验收锁定选型）、close（归档/关闭废弃子会话）",
              },
            ),
    eco_id: Type.Optional(
      Type.String({
        description: "request_sch_eco / complete_sch_eco 必填：由 analyze.pin_swap_candidates 生成的 ECO 编号",
      }),
    ),
    summary: Type.Optional(
      Type.String({
        description: "complete_sch_eco 可选：向 PCB 编排汇报原理图换脚返工与页级验收结果摘要",
      }),
    ),
    task_id: Type.Optional(
      Type.String({
        description: "dispatch(selection/library/script) 与 lock 必填：plan.yaml 中的任务 ID，如 T1-power；dispatch(audit/pcb_*) 与 handoff_to_pcb 可省略",
      }),
    ),
    role: Type.Optional(
      env.agentRole === "orchestrator"
        ? Type.Union(
            [
              Type.Literal("selection"),
              Type.Literal("library"),
              Type.Literal("script"),
              Type.Literal("audit"),
            ],
            {
              description:
                "dispatch 必填：SCH 子会话角色（selection S2 选型 / library S2.5 按需建库 / script S3 画图 / audit S4 终审与建档；向 PCB 交棒请直接用 action='handoff_to_pcb'）",
            },
          )
        : env.agentRole === "pcb_floorplan"
          ? Type.Union(
              [
                Type.Literal("pcb_layout"),
                Type.Literal("pcb_review"),
                Type.Literal("pcb_silkscreen"),
                Type.Literal("audit"),
              ],
              {
                description:
                  "dispatch 必填：PCB 子会话角色（pcb_layout 局部异形成块 / pcb_review 沙箱终审与电气四重验收导出 / pcb_silkscreen 电气通过后按需拉起的丝印与 SVG 美工专员 / audit 仅在外部手绘图缺 pcb-brief.yaml 时补建档）",
              },
            )
          : Type.Union(
              [
                Type.Literal("selection"),
                Type.Literal("library"),
                Type.Literal("script"),
                Type.Literal("audit"),
                Type.Literal("pcb_floorplan"),
                Type.Literal("pcb_layout"),
                Type.Literal("pcb_review"),
                Type.Literal("pcb_silkscreen"),
              ],
              {
                description:
                  "dispatch 必填：派发角色（SCH 侧：selection / library / script / audit；PCB 侧：pcb_layout / pcb_review / pcb_silkscreen；SCH 向 PCB 交棒用 action='handoff_to_pcb'）",
              },
            ),
    ),
    audit_scope: Type.Optional(
      Type.Union([Type.Literal("page"), Type.Literal("project")], {
        description: "dispatch(role='audit') 可选：'page'（单页完工整理与审计）或 'project'（全工程跨页整体审计）",
      }),
    ),
    brief: Type.Optional(
      Type.String({
        description:
          "dispatch / handoff_to_pcb 可选：补充约束、用户偏好、关键设计摘要、推荐板框信息或位号起始建议",
      }),
    ),
    target_page: Type.Optional(
      Type.String({ description: "dispatch(script/audit) 可选：目标原理图页名称，如 P1_Power_USB" }),
    ),
    rework: Type.Optional(
      Type.Boolean({
        description:
          "dispatch / handoff_to_pcb 可选：设为 true 允许针对已完成/已锁定/超80轮旧子会话或中断任务新开干净会话返工",
      }),
    ),
    ...(env.agentRole !== "orchestrator"
      ? {
          module_id: Type.Optional(
            Type.String({ description: "dispatch(pcb_layout) 必填：绑定的 PCB 模块拼块 ID（如 T1-power / T2-mcu / T3-io）" }),
          ),
          staged_id: Type.Optional(
            Type.String({ description: "dispatch/message(pcb_review, review_stage='land_placement') 必填：由 eda_pcb_block_pack 生成的待审沙箱暂存单 ID" }),
          ),
          review_stage: Type.Optional(
            Type.Union(
              [
                Type.Literal("land_placement"),
                Type.Literal("electrical_signoff"),
                Type.Literal("final_export"),
              ],
              {
                description:
                  "dispatch/message(pcb_review) 显式阶段契约：land_placement（沙箱审单并原子落盘摆件，必传 staged_id）/ electrical_signoff（实板四重电气终审，必跑飞线+DRC+DFM+仿真）/ final_export（丝印复核与导出制板文件）",
              },
            ),
          ),
          authorize_apply: Type.Optional(
            Type.Boolean({
              description: "dispatch/message(pcb_review, review_stage='land_placement') 可选：用户是否已预授权审单 0 P0 后直接落盘（减少打断）",
            }),
          ),
          fix_notes: Type.Optional(
            Type.Array(Type.String(), {
              description: "message(pcb_review) 推荐：本轮 pcb_floorplan 已定向修复的缺陷条目说明列表，便于终审精准复核",
            }),
          ),
          export_kinds: Type.Optional(
            Type.Array(
              Type.Union([
                Type.Literal("gerber"),
                Type.Literal("bom"),
                Type.Literal("pick_place"),
                Type.Literal("step"),
                Type.Literal("pdf"),
                Type.Literal("netlist"),
              ]),
              { description: "dispatch/message(pcb_review, review_stage='final_export') 可选：需要导出的制板文件清单" },
            ),
          ),
          refs: Type.Optional(
            Type.Array(Type.String(), {
              description: "dispatch(pcb_layout) 可选：显式指定该拼块负责的器件位号清单（拆分模块、自定义 module_id 或 rework_mode=true 热区返工时必填）",
            }),
          ),
          rework_mode: Type.Optional(
            Type.Boolean({
              description: "dispatch(pcb_layout) 可选：设为 true 启用 Stage 3 实板原地热区返工纯沙箱模式（place.rework_region，必填 refs[] 锁定可动器件，收敛后交回 staged_id 由 pcb_floorplan 一步原子落盘）",
            }),
          ),
          ...(env.legacyPcbGates || env.agentRole === "general"
            ? {
                dispatch_epoch: Type.Optional(
                  Type.Number({ description: "仅旧版兼容：工单代次标识" }),
                ),
                region_box: Type.Optional(
                  Type.Object(
                    {
                      x: Type.Optional(Type.Number()),
                      y: Type.Optional(Type.Number()),
                      w: Type.Optional(Type.Number()),
                      h: Type.Optional(Type.Number()),
                      minXMm: Type.Optional(Type.Number()),
                      minYMm: Type.Optional(Type.Number()),
                      maxXMm: Type.Optional(Type.Number()),
                      maxYMm: Type.Optional(Type.Number()),
                    },
                    { description: "仅旧版兼容：参考目标区域尺寸提示（mm）" },
                  ),
                ),
              }
            : {}),
        }
      : {}),
    session_id: Type.Optional(
      Type.String({ description: "message / close 必填：目标子会话 ID（可从 status 获取）" }),
    ),
    prompt: Type.Optional(
      Type.String({ description: "message 必填：发给子会话的返工/补充指令" }),
    ),
    reason: Type.Optional(
      Type.String({ description: "close 可选：归档关闭原因说明（如「已回退工程并重开新终审」）" }),
    ),
    force: Type.Optional(
      Type.Boolean({ description: "close 可选：目标子会话仍在 working/awaiting 时是否强制中止并关闭，默认 false" }),
    ),
    include_closed: Type.Optional(
      Type.Boolean({ description: "status 可选：是否同时返回已 close 归档的历史子会话，默认 false" }),
    ),
    provider: Type.Optional(
      Type.String({ description: "dispatch / handoff_to_pcb 可选：临时覆盖角色默认 Provider" }),
    ),
    model: Type.Optional(
      Type.String({ description: "dispatch / handoff_to_pcb 可选：临时覆盖角色默认 Model ID" }),
    ),
  });
}

export async function executeSubsession(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildSubsessionParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postPinionJson(
    "/api/eda/subsession",
    {
      action: params.action,
      parent_session_id: rt.env.currentSessionId || undefined,
      cwd: ctx.cwd,
      eco_id: params.eco_id,
      summary: params.summary,
      task_id: params.task_id,
      role: params.role,
      audit_scope: params.audit_scope,
      brief: params.brief,
      target_page: params.target_page,
      rework: params.rework,
      module_id: params.module_id,
      dispatch_epoch: params.dispatch_epoch,
      staged_id: params.staged_id,
      review_stage: params.review_stage,
      authorize_apply: params.authorize_apply,
      fix_notes: params.fix_notes,
      export_kinds: params.export_kinds,
      refs: params.refs,
      rework_mode: params.rework_mode,
      region_box: params.region_box,
      session_id: params.session_id,
      prompt: params.prompt,
      reason: params.reason,
      force: params.force,
      include_closed: params.include_closed,
      provider: params.provider,
      model: params.model,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export function buildSubmitArtifactParams(env: EdaToolEnv) {
  return env.agentRole === "audit"
    ? Type.Object({
        summary: Type.Optional(Type.String({ description: "简明审计结论摘要（finalize=true 时必填）" })),
        report_md: Type.Optional(
          Type.String({
            description:
              "Markdown 审计报告正文或分段内容（支持多次 write_mode='replace'|'append' 分段写入；finalize=true 时可省略以直接提交已暂存文件）",
          }),
        ),
        audit_scope: Type.Union([Type.Literal("page"), Type.Literal("project")], {
          description: "审计范围：'page'（单页审计）或 'project'（全工程整体审计）",
        }),
        verdict: Type.Union(
          [Type.Literal("pass"), Type.Literal("pass_with_warnings"), Type.Literal("fail")],
          {
            description:
              "'pass'（全部通过）、'pass_with_warnings'（无 P0 阻断但有优化建议）、'fail'（存在 P0 电气错线/缺件/未解溢页需返工）",
          },
        ),
        target_page: Type.Optional(
          Type.String({ description: "本次审计的原理图页名（单页审计必填）" }),
        ),
        task_id: Type.Optional(
          Type.String({ description: "单页审计（audit_scope='page'）单任务页必填（多任务页改传 task_ids）；全工程审计可省略" }),
        ),
        task_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "单页审计（audit_scope='page'）关联多个任务模块时必填，如 ['T1-power', 'T2-mcu']（用于精准作用域晋级与子电路收割）",
          }),
        ),
        write_mode: Type.Optional(
          Type.Union([Type.Literal("replace"), Type.Literal("append")], {
            description: "写入模式：'replace'（覆盖，默认）或 'append'（在原文件末尾追加下一段）",
          }),
        ),
        finalize: Type.Optional(
          Type.Boolean({
            description: "是否正式归档并唤醒主会话：默认 true；分段写入中间步骤请传 false",
          }),
        ),
        electrical_report: Type.Optional(
          Type.Union(
            [
              Type.String({ description: "服务端 eda_sch_electrical_verify 签发的 reportId 简写" }),
              Type.Object({
                reportId: Type.String({ description: "服务端签发的电气验证 reportId" }),
                taskId: Type.Optional(Type.String()),
                moduleId: Type.Optional(Type.String()),
                contentHash: Type.Optional(Type.String()),
              }),
            ],
            { description: "可选：服务端签发的物理电气验证回执（传 reportId 或带作用域对象）" },
          ),
        ),
        electrical_reports: Type.Optional(
          Type.Array(
            Type.Union([
              Type.String(),
              Type.Object({
                reportId: Type.String(),
                taskId: Type.Optional(Type.String()),
                moduleId: Type.Optional(Type.String()),
                contentHash: Type.Optional(Type.String()),
              }),
            ]),
            { description: "可选：多模块物理电气验证回执数组" },
          ),
        ),
        verification_checks: Type.Optional(Type.Record(Type.String(), Type.Any())),
        lcsc_verified_parts: Type.Optional(
          Type.Union([Type.Array(Type.Record(Type.String(), Type.Any())), Type.Record(Type.String(), Type.Any())], {
            description: "可选：服务端/立创实时核验的器件库存与 UUID 证据数组（用于将收割模块晋级为 verified）",
          }),
        ),
      })
    : env.agentRole === "script"
      ? Type.Object({
          task_id: Type.String({
            description: "必填：plan.yaml 中的任务 ID，如 T1-power",
          }),
          status: Type.Optional(
            Type.Union([Type.Literal("completed"), Type.Literal("blocked")], {
              description:
                "提交状态：默认 'completed'（全页完工验收后交付）；当遇到蓝图 circuit.yaml 引脚/网表写错、库符号冲突、器件 UUID 失效或工具门禁阻断且脚本无权修改蓝图时，传 'blocked' 立即自动上报回调主会话（编排）裁决修正（跳过完工校验、不标记 completed、禁止用 ask_user 打断用户）",
            }),
          ),
          blocker_kind: Type.Optional(
            Type.Union(
              [
                Type.Literal("blueprint_net_conflict"),
                Type.Literal("symbol_pin_mismatch"),
                Type.Literal("part_uuid_invalid"),
                Type.Literal("gate_deadlock"),
                Type.Literal("other"),
              ],
              {
                description:
                  "仅 status='blocked' 时可选：阻断类别（blueprint_net_conflict 蓝图网表引脚冲突 / symbol_pin_mismatch 库符号引脚不符 / part_uuid_invalid 器件 UUID 或立创编号失效 / gate_deadlock 门禁死锁 / other）",
              },
            ),
          ),
          suggested_fix: Type.Optional(
            Type.String({
              description:
                "仅 status='blocked' 时推荐必填：给主会话（编排）的具体一手实测证据与建议修法（如实测引脚号、建议 eda_sync_module_blueprint 改哪条网络，或需换哪颗料）",
            }),
          ),
          summary: Type.Optional(
            Type.String({ description: "简明施工与回读验收摘要（finalize=true 或 status='blocked' 时必填）" }),
          ),
          design_md: Type.Optional(
            Type.String({
              description:
                "可选：要追加到 modules/<task_id>/design.md 末尾的详细施工/阻塞记录（严禁覆写正文或修改 circuit.yaml）",
            }),
          ),
          write_mode: Type.Optional(
            Type.Union([Type.Literal("append")], {
              description: "施工记录固定追加写入（append），绝不覆写选型正文",
            }),
          ),
          finalize: Type.Optional(
            Type.Boolean({
              description:
                "是否标记任务 completed 并自动唤醒主会话：默认 true；分段追加时传 false（status='blocked' 时自动跳过 completed 标记但立即唤醒主会话）",
            }),
          ),
        })
      : env.agentRole === "orchestrator"
        ? Type.Object({
            task_id: Type.String({
              description: "必填：plan.yaml 中的任务 ID，如 T1-power",
            }),
            summary: Type.Optional(Type.String({ description: "简明修订摘要（finalize=true 时推荐必填）" })),
            circuit_yaml: Type.Optional(
              Type.String({
                description:
                  "符合 CircuitYamlSchema 的 YAML 1.2 文本或分片（支持 finalize=false 分步暂存；finalize=true 时若已暂存可省略）",
              }),
            ),
            design_md: Type.Optional(
              Type.String({
                description: "Markdown 设计说明或分片（支持 finalize=false 分步暂存）",
              }),
            ),
            write_mode: Type.Optional(
              Type.Union([Type.Literal("replace"), Type.Literal("append")], {
                description: "单文件写入模式：'replace'（覆盖，默认）或 'append'（末尾追加）",
              }),
            ),
            finalize: Type.Optional(
              Type.Boolean({
                description: "是否执行最终校验并保持原任务状态：默认 true；分步写大文件时先传 false 暂存",
              }),
            ),
          })
        : Type.Object({
          task_id: Type.String({
            description: "必填：plan.yaml 中的任务 ID，如 T1-power",
          }),
          summary: Type.Optional(Type.String({ description: "简明交付/修订结论摘要（finalize=true 时推荐必填）" })),
          circuit_yaml: Type.Optional(
            Type.String({
              description:
                "符合 CircuitYamlSchema 的 YAML 1.2 文本或分片（支持 finalize=false + write_mode='replace'|'append' 分多次写入；若之前已分步写完，最后 finalize=true 时可省略）",
            }),
          ),
          design_md: Type.Optional(
            Type.String({
              description:
                "Markdown 设计说明或分片（支持 finalize=false + write_mode='replace'|'append' 分多次写入；若之前已分步写完，最后 finalize=true 时可省略并自动保留已落盘内容）",
            }),
          ),
          write_mode: Type.Optional(
            Type.Union([Type.Literal("replace"), Type.Literal("append")], {
              description: "单文件写入模式：'replace'（覆盖，默认）或 'append'（在文件末尾追加，保留缩进与换行）",
            }),
          ),
          finalize: Type.Optional(
            Type.Boolean({
              description:
                "是否执行最终校验、流转状态并唤醒主会话：默认 true；分步写大文件时先传 false 暂存，全部写完后再传 true 正式交付；已有暂存文件时可省略本次分片做幂等重试",
            }),
          ),
          electrical_report: Type.Optional(
            Type.Union(
              [
                Type.String({ description: "服务端 eda_sch_electrical_verify 签发的 reportId 简写" }),
                Type.Object({
                  reportId: Type.String({ description: "服务端签发的电气验证 reportId" }),
                  taskId: Type.Optional(Type.String()),
                  moduleId: Type.Optional(Type.String()),
                  contentHash: Type.Optional(Type.String()),
                }),
              ],
              { description: "S2 正式交付推荐：传入 eda_sch_electrical_verify 签发的同版 reportId（供下游 S4 收割验证复用）" },
            ),
          ),
          electrical_reports: Type.Optional(
            Type.Array(
              Type.Union([
                Type.String(),
                Type.Object({
                  reportId: Type.String(),
                  taskId: Type.Optional(Type.String()),
                  moduleId: Type.Optional(Type.String()),
                  contentHash: Type.Optional(Type.String()),
                }),
              ]),
            ),
          ),
          verification_checks: Type.Optional(Type.Record(Type.String(), Type.Any())),
          lcsc_verified_parts: Type.Optional(
            Type.Union([Type.Array(Type.Record(Type.String(), Type.Any())), Type.Record(Type.String(), Type.Any())], {
              description: "可选：立创实时核验器件库存与 UUID 证据数组",
            }),
          ),
        });
}

export async function executeSubmitArtifact(
  rt: EdaToolRuntime,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const isScriptBlockedEscalation =
    rt.env.agentRole === "script" && params.status === "blocked";
  const unfinished =
    !isScriptBlockedEscalation &&
    params.finalize !== false &&
    (await rt.script?.beforeSubmit({ cwd: ctx.cwd, signal }));
  if (unfinished) return asTextResult(unfinished, true);
  let resolvedTaskId = typeof params.task_id === "string" ? params.task_id.trim() : "";
  if (!resolvedTaskId && rt.env.agentRole !== "audit") {
    const yamlText = typeof params.circuit_yaml === "string" ? params.circuit_yaml : "";
    const m = yamlText.match(/^\s*task_id\s*:\s*["']?([^"'\r\n#]+)["']?/m);
    if (m?.[1]?.trim()) resolvedTaskId = m[1].trim();
    else if (process.env.EDA_TASK_ID?.trim()) resolvedTaskId = process.env.EDA_TASK_ID.trim();
  }
  const normalizeElecRef = (raw: unknown): Record<string, unknown> | undefined => {
    if (typeof raw === "string" && raw.trim()) {
      return { reportId: raw.trim(), ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}) };
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    return undefined;
  };
  const normalizedElectricalReport = normalizeElecRef(params.electrical_report);
  const normalizedElectricalReports = Array.isArray(params.electrical_reports)
    ? params.electrical_reports.map(normalizeElecRef).filter((x): x is Record<string, unknown> => Boolean(x))
    : undefined;
  const blockerKind =
    typeof params.blocker_kind === "string" && params.blocker_kind.trim()
      ? params.blocker_kind.trim()
      : undefined;
  const suggestedFix =
    typeof params.suggested_fix === "string" && params.suggested_fix.trim()
      ? params.suggested_fix.trim()
      : undefined;
  const result = (await rt.postJson(
    "/api/workflow/artifact",
    {
      cwd: ctx.cwd,
      task_id: resolvedTaskId,
      ...(Array.isArray(params.task_ids) && params.task_ids.length > 0
        ? { task_ids: params.task_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0) }
        : {}),
      role: rt.env.agentRole,
      circuit_yaml: params.circuit_yaml,
      design_md: params.design_md,
      report_md: params.report_md,
      audit_scope: params.audit_scope,
      target_page: params.target_page,
      verdict: params.verdict,
      summary: typeof params.summary === "string" ? params.summary : "",
      ...(isScriptBlockedEscalation
        ? {
            script_status: "blocked",
            ...(blockerKind ? { blocker_kind: blockerKind } : {}),
            ...(suggestedFix ? { suggested_fix: suggestedFix } : {}),
          }
        : {}),
      write_mode:
        rt.env.agentRole === "script"
          ? "append"
          : params.write_mode === "append"
            ? "append"
            : "replace",
      finalize: isScriptBlockedEscalation ? false : params.finalize !== false,
      ...(normalizedElectricalReport ? { electrical_report: normalizedElectricalReport } : {}),
      ...(normalizedElectricalReports && normalizedElectricalReports.length > 0
        ? { electrical_reports: normalizedElectricalReports }
        : {}),
      ...(params.verification_checks &&
      typeof params.verification_checks === "object" &&
      !Array.isArray(params.verification_checks)
        ? { verification_checks: params.verification_checks }
        : {}),
      ...(Array.isArray(params.lcsc_verified_parts) ||
      (params.lcsc_verified_parts && typeof params.lcsc_verified_parts === "object")
        ? { lcsc_verified_parts: params.lcsc_verified_parts }
        : {}),
    },
    25000,
    signal,
  )) as {
    ok?: boolean;
    finalized?: boolean;
    blocked?: boolean;
    task_id?: string;
    status?: string;
    verdict?: string;
    new_status?: string;
    circuit_yaml_path?: string;
    design_md_path?: string;
    report_md_path?: string;
    warnings?: string[];
    [k: string]: unknown;
  };

  // Hook: when a selection/script/audit subsession finishes its FINAL deliverable
  // OR when `script` escalates a blueprint/gate blocker (`status="blocked"`), schedule parent wakeup.
  // Never trigger on intermediate `finalize: false` staged chunks!
  const shouldNotifyParent =
    result?.ok === true &&
    (result?.finalized !== false || (isScriptBlockedEscalation && result?.blocked === true)) &&
    (rt.env.agentRole === "selection" || rt.env.agentRole === "script" || rt.env.agentRole === "audit") &&
    Boolean(rt.env.currentSessionId);

  if (shouldNotifyParent) {
    try {
      const escalationSummary = isScriptBlockedEscalation
        ? [
            typeof params.summary === "string" ? params.summary.trim() : "",
            suggestedFix ? `建议修法：${suggestedFix}` : "",
          ]
            .filter(Boolean)
            .join(" ｜ ")
        : params.summary;
      const cb = (await rt.postPinionJson(
        "/api/eda/subsession",
        {
          action: "notify_parent",
          session_id: rt.env.currentSessionId,
          cwd: ctx.cwd,
          task_id: resolvedTaskId || result.task_id || "",
          role: rt.env.agentRole,
          summary: escalationSummary,
          new_status: isScriptBlockedEscalation ? "blocked" : (result.status ?? result.new_status),
          verdict: isScriptBlockedEscalation
            ? (blockerKind ?? "blocked")
            : (result.verdict ?? params.verdict),
          ...(isScriptBlockedEscalation ? { gate_action: "script_blocked" } : {}),
          audit_scope: params.audit_scope,
          target_page: params.target_page,
          circuit_yaml_path: result.circuit_yaml_path,
          design_md_path: result.design_md_path,
          report_md_path: result.report_md_path,
          warnings: result.warnings,
        },
        5000,
        signal,
      )) as {
        ok?: boolean;
        notified?: boolean;
        parent_session_id?: string;
        data?: { ok?: boolean; notified?: boolean; parent_session_id?: string };
      };
      const notified = cb?.data?.notified === true || cb?.notified === true;
      if (notified) {
        result.parent_callback_scheduled = true;
        result.next_step = isScriptBlockedEscalation
          ? "施工阻塞已落盘并已登记自动回调唤醒主会话（编排）裁决修正。请立即简洁汇报当前阻塞与等待主会话修正后结束本轮，严禁弹 ask_user 打断用户或继续重试被拦截的画布写入工具。"
          : "交付物已正式落盘并已登记自动回调主会话。请立即用简洁摘要结束本轮回复，严禁在 finalize 后继续调用审图/查坐标/画布写入工具（以免拖延回调或与下游任务竞争单画布）。";
      }
    } catch {
      // Non-fatal: artifact is already persisted on disk
    }
  }

  return asTextResult(result, result?.ok === false);
}

export const askUserParams = Type.Object({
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
          description: "该问题的候选方案列表（建议把最推荐的方案放在首项或标注“(推荐)”，系统会自动提供自定义输入与最终补充说明，无需手写“其他”）",
        }),
        recommended: Type.Optional(
          Type.Union([Type.String(), Type.Array(Type.String())], {
            description: "可选：明确指定推荐选项的完整文本（单选填字符串，多选可填字符串数组）；挂机模式下超时将自动采纳推荐项",
          }),
        ),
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
  recommended: Type.Optional(
    Type.Union([Type.String(), Type.Array(Type.String())], {
      description: "单题兼容字段：可选，明确指定推荐选项文本（挂机模式超时将自动采纳）",
    }),
  ),
  multi_select: Type.Optional(
    Type.Boolean({ description: "单题兼容字段：是否允许多选，默认 false" }),
  ),
  allow_custom: Type.Optional(
    Type.Boolean({ description: "单题兼容字段：是否允许自定义输入，默认 true" }),
  ),
});

export async function executeAskUser(
  rt: EdaToolRuntime,
  params: Static<typeof askUserParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  if (signal?.aborted) {
    return asTextResult({ ok: false, aborted: true, error: "操作已被用户停止" }, true);
  }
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
    recommended?: string | string[];
    multi_select: boolean;
    allow_custom: boolean;
  };

  const cleanOptions = (rawOpts: string[]) => {
    const filtered = rawOpts.map((o) => o.trim()).filter((o) => o && !CUSTOM_OPTION_RE.test(o));
    return filtered.length > 0 ? filtered : rawOpts.map((o) => o.trim()).filter(Boolean);
  };

  const cleanRecommended = (raw: string | string[] | undefined): string | string[] | undefined => {
    if (typeof raw === "string") {
      const s = raw.trim();
      return s || undefined;
    }
    if (Array.isArray(raw)) {
      const list = raw.map((x) => String(x).trim()).filter(Boolean);
      return list.length > 0 ? list : undefined;
    }
    return undefined;
  };

  const questions: NormalizedQuestion[] = [];
  if (Array.isArray(params.questions) && params.questions.length > 0) {
    params.questions.forEach((q, idx) => {
      const opts = cleanOptions(q.options ?? []);
      if (!q.question?.trim() || opts.length === 0) return;
      const rec = cleanRecommended(q.recommended);
      questions.push({
        id: q.id?.trim() || `q${idx + 1}`,
        question: q.question.trim(),
        options: opts,
        ...(rec !== undefined ? { recommended: rec } : {}),
        multi_select: Boolean(q.multi_select),
        allow_custom: q.allow_custom !== false,
      });
    });
  } else if (Array.isArray(params.options) && params.options.length > 0) {
    const opts = cleanOptions(params.options);
    if (opts.length > 0) {
      const rec = cleanRecommended(params.recommended);
      questions.push({
        id: "q1",
        question: params.title?.trim() || "请确认以下方案",
        options: opts,
        ...(rec !== undefined ? { recommended: rec } : {}),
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

  const NO_ANSWER_TEXT = "用户没有对这个问题做回答。";

  // Pinion UI structured multi-question + confirmation card via ctx.ui.editor
  if (process.env.EDA_ASK_USER_BATCH === "1") {
    const payload = JSON.stringify({
      __eda_ask_user_v1: true,
      title: cardTitle,
      questions,
    });
    const raw = await raceWithAbort(ctx.ui.editor(cardTitle, payload), signal);
    if (signal?.aborted) {
      return asTextResult({ ok: true, cancelled: true, aborted: true, answer: NO_ANSWER_TEXT });
    }
    if (raw === undefined) {
      const emptyAnswers = questions.map((q) => ({
        id: q.id,
        question: q.question,
        selected: [] as string[],
        answer: NO_ANSWER_TEXT,
      }));
      return asTextResult({
        ok: true,
        cancelled: true,
        answers: emptyAnswers,
        answer: NO_ANSWER_TEXT,
        note: "",
      });
    }
    try {
      const parsed = JSON.parse(raw) as {
        answers?: Array<{
          id: string;
          question?: string;
          selected?: string[];
          custom?: string;
          answer?: string;
        }>;
        note?: string;
      };
      const rawList = Array.isArray(parsed.answers) ? parsed.answers : [];
      const byId = new Map(rawList.map((a) => [a.id, a]));
      const answers = questions.map((q) => {
        const item = byId.get(q.id);
        const selected = Array.isArray(item?.selected)
          ? item!.selected.map((s) => String(s).trim()).filter(Boolean)
          : [];
        const custom = typeof item?.custom === "string" ? item.custom.trim() : "";
        const isEmpty = selected.length === 0 && !custom;
        const values = [...selected, ...(custom ? [custom] : [])];
        return {
          id: q.id,
          question: q.question,
          selected,
          ...(custom ? { custom } : {}),
          answer: isEmpty
            ? NO_ANSWER_TEXT
            : q.multi_select
              ? values
              : values[0],
        };
      });
      const note = typeof parsed.note === "string" ? parsed.note.trim() : "";

      if (questions.length === 1 && answers.length === 1) {
        const first = answers[0];
        return asTextResult({
          ok: true,
          cancelled: false,
          custom: Boolean(first.custom),
          answer: first.answer,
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
      const trimmedRaw = raw.trim();
      const finalAns = trimmedRaw || NO_ANSWER_TEXT;
      return asTextResult({
        ok: true,
        cancelled: false,
        answer: finalAns,
        answers: [
          {
            id: questions[0].id,
            question: questions[0].question,
            selected: [],
            ...(trimmedRaw ? { custom: trimmedRaw } : {}),
            answer: finalAns,
          },
        ],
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
    const selected = await raceWithAbort(ctx.ui.select(`${prefix}${q.question}`, list), signal);
    if (selected === undefined) {
      return asTextResult({ ok: true, cancelled: true, ...(signal?.aborted ? { aborted: true } : {}), answers, answer: null });
    }
    if (selected === CUSTOM_LABEL) {
      const custom = await raceWithAbort(ctx.ui.input(`${prefix}${q.question}`, "请输入你的决定或修改要求..."), signal);
      if (custom === undefined) {
        return asTextResult({ ok: true, cancelled: true, ...(signal?.aborted ? { aborted: true } : {}), answers, answer: null });
      }
      answers.push({ id: q.id, question: q.question, selected: [], custom });
    } else {
      answers.push({ id: q.id, question: q.question, selected: [selected] });
    }
  }

  const noteInput = await raceWithAbort(ctx.ui.input("补充说明（可选，直接回车跳过）", "补充额外约束、参数要求或备注..."), signal);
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
}
