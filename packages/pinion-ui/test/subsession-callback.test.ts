import { describe, expect, test } from "bun:test";
import { Emitter } from "@/lib/emitter";
import {
  buildParentWakeupPrompt,
  scheduleParentWakeup,
  type ArtifactCallbackPayload,
} from "@/lib/eda/subsessionCallback";
import type { PiEvent } from "@/lib/pi/types";

const BASE_PAYLOAD: ArtifactCallbackPayload = {
  childSessionId: "child-1",
  childSessionName: "[选型] T1-power: 电源模块",
  parentSessionId: "parent-orch-1",
  taskId: "T1-power",
  role: "selection",
  summary: "完成 BQ24074 + TPS63031 选型",
  newStatus: "selection_review",
  circuitYamlPath: ".eda-agent/modules/T1-power/circuit.yaml",
  designMdPath: ".eda-agent/modules/T1-power/design.md",
  stats: { components: 22, dnp_components: 0, nets: 13, ports: 3 },
  planChanges: ["CN3065 缺货改用 BQ24074"],
  ports: ["VDD_3V3(power)", "GND(power)", "VBAT(power)"],
};

function waitTicks(ms = 15): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("subsession delivery -> parent orchestrator wakeup hook", () => {
  test("wakes parent ONCE upon child agent_settled with artifact details and child reply excerpt", async () => {
    const bus = new Emitter();
    const calls: Array<{ parentId: string; message: string }> = [];

    const res = scheduleParentWakeup(BASE_PAYLOAD, {
      isChildLive: () => true,
      subscribeChild: (_id, fn) => bus.on("ev", fn),
      getChildLastReply: async () => "已完成 T1-power 选型并提交。",
      promptParent: async (parentId, message) => {
        calls.push({ parentId, message });
      },
      fallbackDelayMs: 5000,
      settleDebounceMs: 5,
    });

    expect(res).toEqual({ scheduled: true, delivery: "on_child_settle" });
    expect(calls.length).toBe(0);

    // Child finishes its final summary turn -> emits agent_settled
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks();

    expect(calls.length).toBe(1);
    expect(calls[0].parentId).toBe("parent-orch-1");
    expect(calls[0].message).toContain("T1-power");
    expect(calls[0].message).toContain("CN3065 缺货改用 BQ24074");
    expect(calls[0].message).toContain("已完成 T1-power 选型并提交。");
    expect(calls[0].message).toContain('subsession(action="lock", task_id="T1-power")');

    // Duplicate settled event must NOT double-wake parent
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks();
    expect(calls.length).toBe(1);
  });

  test("falls back to timer when child does not settle promptly, and ignores late settle", async () => {
    const bus = new Emitter();
    const calls: Array<{ parentId: string; message: string }> = [];

    scheduleParentWakeup(
      { ...BASE_PAYLOAD, childSessionId: "child-fallback", role: "script", newStatus: "completed" },
      {
        isChildLive: () => true,
        subscribeChild: (_id, fn) => bus.on("ev", fn),
        getChildLastReply: async () => null,
        promptParent: async (parentId, message) => {
          calls.push({ parentId, message });
        },
        fallbackDelayMs: 25,
      },
    );

    await waitTicks(60);
    expect(calls.length).toBe(1);
    expect(calls[0].message).toContain("脚本施工子会话");
    expect(calls[0].message).toContain("eda_schematic_summary");
    expect(calls[0].message).not.toContain("eda_drc_check");

    // Late agent_settled must not trigger a second wakeup
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks();
    expect(calls.length).toBe(1);
  });

  test("cancels pending parent wakeup if user explicitly aborts or kills the child", async () => {
    const bus = new Emitter();
    const calls: Array<{ parentId: string; message: string }> = [];

    scheduleParentWakeup(
      { ...BASE_PAYLOAD, childSessionId: "child-aborted" },
      {
        isChildLive: () => true,
        subscribeChild: (_id, fn) => bus.on("ev", fn),
        getChildLastReply: async () => null,
        promptParent: async (parentId, message) => {
          calls.push({ parentId, message });
        },
        fallbackDelayMs: 40,
      },
    );

    bus.emit("ev", { type: "client_exit", reason: "aborted" } satisfies PiEvent);
    await waitTicks(70);
    expect(calls.length).toBe(0);
  });

  test("re-submitting replaces pending wakeup so parent wakes only once with latest summary", async () => {
    const bus = new Emitter();
    const calls: Array<{ parentId: string; message: string }> = [];

    const deps = {
      isChildLive: () => true,
      subscribeChild: (_id: string, fn: (ev: PiEvent) => void) => bus.on("ev", fn),
      getChildLastReply: async () => null,
      promptParent: async (parentId: string, message: string) => {
        calls.push({ parentId, message });
      },
      fallbackDelayMs: 5000,
      settleDebounceMs: 5,
    };

    scheduleParentWakeup({ ...BASE_PAYLOAD, childSessionId: "child-dup", summary: "v1" }, deps);
    scheduleParentWakeup({ ...BASE_PAYLOAD, childSessionId: "child-dup", summary: "v2-final" }, deps);

    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks();

    expect(calls.length).toBe(1);
    expect(calls[0].message).toContain("v2-final");
    expect(calls[0].message).not.toContain("v1");
  });

  test("immediate wakeup when child is already exited and buildParentWakeupPrompt formats cleanly", async () => {
    const calls: Array<{ parentId: string; message: string }> = [];
    const res = scheduleParentWakeup(
      { ...BASE_PAYLOAD, childSessionId: "child-done" },
      {
        isChildLive: () => false,
        getChildLastReply: async () => "done",
        promptParent: async (parentId, message) => {
          calls.push({ parentId, message });
        },
      },
    );
    expect(res).toEqual({ scheduled: true, delivery: "immediate" });
    await waitTicks();
    expect(calls.length).toBe(1);
    expect(buildParentWakeupPrompt(BASE_PAYLOAD)).toContain("派发完新子会话后请立即结束本轮");

    const auditPrompt = buildParentWakeupPrompt({
      childSessionId: "child-audit",
      childSessionName: "[审计] 全工程整体审计",
      parentSessionId: "parent-orch-1",
      taskId: "project-audit",
      role: "audit",
      auditScope: "project",
      verdict: "pass_with_warnings",
      reportMdPath: ".eda-agent/audit-report.md",
      summary: "已完成出页归位与栅格对齐，DRC 0 错",
    });
    expect(auditPrompt).toContain("审图审计子会话");
    expect(auditPrompt).toContain("全工程整体审计");
    expect(auditPrompt).toContain("pass_with_warnings");
    expect(auditPrompt).toContain(".eda-agent/audit-report.md");
  });

  test("formats V4 PCB stage relay wakeup prompts across handoff -> floorplan -> parallel layout -> trunk -> review", () => {
    const handoffPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-handoff",
      childSessionName: "[PCB交接] 交接建档",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-mark_brief_ready",
      role: "pcb_handoff",
      gateAction: "mark_brief_ready",
      gatePhase: "p1_ready",
      summary: "全板 100% 器件归属与 DNP 表已落盘",
    });
    expect(handoffPrompt).toContain("PCB 交接建档子会话");
    expect(handoffPrompt).toContain('action="handoff_to_pcb"');

    // Regression: pcb_floorplan calling mark_brief_ready mid-flight must NOT tell orchestrator to dispatch a duplicate pcb_floorplan
    const floorplanMidBriefPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-fp-mid",
      childSessionName: "[PCB规划] 整板规划",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-mark_brief_ready",
      role: "pcb_floorplan",
      gateAction: "mark_brief_ready",
      gatePhase: "p1_ready",
    });
    expect(floorplanMidBriefPrompt).toContain("PCB 编排进度已更新");
    expect(floorplanMidBriefPrompt).not.toContain('subsession(action="dispatch", role="pcb_floorplan")');

    const lockPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-fp1",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-lock_floorplan",
      role: "pcb_floorplan",
      gateAction: "lock_floorplan",
      gatePhase: "p2_local_layout",
      pendingModules: [
        { moduleId: "mod_ic_star", status: "pending", archetype: "ic_star" },
        { moduleId: "mod_bpf_array", status: "pending", archetype: "hybrid_bank" },
      ],
    });
    expect(lockPrompt).toContain("mod_ic_star[ic_star]:pending");
    expect(lockPrompt).toContain("mod_bpf_array[hybrid_bank]:pending");
    expect(lockPrompt).toContain("PCB 编排进度已更新");

    const layoutMidPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-lay1",
      parentSessionId: "parent-orch-1",
      taskId: "mod_ic_star",
      role: "pcb_layout",
      moduleId: "mod_ic_star",
      dispatchEpoch: 1,
      gateAction: "complete_local",
      gatePhase: "p2_local_layout",
    });
    expect(layoutMidPrompt).toContain("- 模块 ID：mod_ic_star");
    expect(layoutMidPrompt).toContain("本轮已回报");
    expect(layoutMidPrompt).toContain("eda_pcb_block_pack");

    const layoutAllDonePrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-lay2",
      parentSessionId: "parent-orch-1",
      taskId: "mod_bpf_array",
      role: "pcb_layout",
      moduleId: "mod_bpf_array",
      dispatchEpoch: 2,
      gateAction: "complete_local",
      gatePhase: "p3_trunk_routing",
    });
    expect(layoutAllDonePrompt).toContain("mod_bpf_array");
    expect(layoutAllDonePrompt).toContain("eda_pcb_block_pack");
    expect(layoutAllDonePrompt).not.toContain('role="pcb_floorplan"');

    const trunkBlockedPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-trunk",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-complete_trunk",
      role: "pcb_floorplan",
      gateAction: "complete_trunk",
      gatePhase: "p2_local_layout",
      blockedModules: ["mod_bpf_array"],
    });
    expect(trunkBlockedPrompt).toContain("出口受阻待返工模块：mod_bpf_array");
    expect(trunkBlockedPrompt).toContain("PCB 编排进度已更新");

    const trunkDonePrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-trunk2",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-complete_trunk",
      role: "pcb_floorplan",
      gateAction: "complete_trunk",
      gatePhase: "p4_review",
    });
    expect(trunkDonePrompt).toContain("complete_trunk");
    expect(trunkDonePrompt).toContain("PCB 编排进度已更新");

    const reviewDispatchPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-rev",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-submit_review",
      role: "pcb_review",
      gateAction: "submit_review",
      gatePhase: "awaiting_user_redispatch_confirm",
      dispatchQueue: [
        { id: "dq-1", targetStage: "p2_local_layout", moduleId: "mod_bpf_array", reason: "磁环间距偏近" },
      ],
    });
    expect(reviewDispatchPrompt).toContain("P4 终审建议回派队列");
    expect(reviewDispatchPrompt).toContain("须经人工勾选确认");
    expect(reviewDispatchPrompt).toContain("[dq-1]");

    const reviewPassedPrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-rev2",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-complete_review",
      role: "pcb_review",
      gateAction: "complete_review",
      gatePhase: "passed",
    });
    expect(reviewPassedPrompt).toContain("passed");
    expect(reviewPassedPrompt).toContain("本轮已回报");
  });

  test("active child streaming events reset the idle fallback timer so parent is not woken prematurely", async () => {
    const bus = new Emitter();
    const calls: Array<{ parentId: string; message: string }> = [];

    scheduleParentWakeup(
      {
        ...BASE_PAYLOAD,
        childSessionId: "child-streaming-debounce",
        designMdLines: 271,
        warnings: ["w1", "w2", "w3", "w4", "w5", "w6"],
      },
      {
        isChildLive: () => true,
        subscribeChild: (_id, fn) => bus.on("ev", fn),
        getChildLastReply: async () => "已完成二次补写并正式收尾。",
        promptParent: async (parentId, message) => {
          calls.push({ parentId, message });
        },
        fallbackDelayMs: 50,
        settleDebounceMs: 5,
        maxFallbackMs: 400,
      },
    );

    // Keep emitting streaming activity every 25ms for ~100ms (> fallbackDelayMs=50ms)
    for (let i = 0; i < 4; i++) {
      await waitTicks(25);
      bus.emit("ev", { type: "message_update" } as PiEvent);
    }
    // Must still NOT have fired prematurely while child is streaming
    expect(calls.length).toBe(0);

    // Once child actually settles, parent wakes once with full metadata
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks(20);
    expect(calls.length).toBe(1);
    expect(calls[0].message).toContain("共 271 行");
    expect(calls[0].message).toContain("共 6 条，以下展示前 4 条");
    expect(calls[0].message).toContain("已完成二次补写并正式收尾。");
  });

  test("peer PCB Orchestrator callbacks: full-project audit directs handoff_to_pcb and pcb_floorplan parent runs P3 directly", () => {
    const auditDone = buildParentWakeupPrompt({
      childSessionId: "child-audit-full",
      childSessionName: "[审计] 全工程终审",
      parentSessionId: "parent-sch-orch",
      parentRole: "orchestrator",
      taskId: "project-audit",
      role: "audit",
      summary: "全工程终审通过，已写入 .eda-agent/pcb-brief.yaml",
      newStatus: "completed",
    });
    expect(auditDone).toContain("handoff_to_pcb");
    expect(auditDone).toContain("退场");

    const pcbOrchP3 = buildParentWakeupPrompt({
      childSessionId: "child-p2-t3",
      childSessionName: "[PCB 局部] T3-io",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "T3-io",
      role: "pcb_layout",
      gateAction: "complete_local",
      gatePhase: "p3_trunk_routing",
    });
    expect(pcbOrchP3).toContain("eda_pcb_block_pack");
    expect(pcbOrchP3).not.toContain("eda_pcb_gate");
    expect(pcbOrchP3).not.toContain('role="pcb_floorplan"');

    // Red-Team P0 regression: audit child calling mark_brief_ready under pcb_floorplan MUST NOT instruct 403 self-dispatch or phantom eda_pcb_gate!
    const markBriefToPcbOrch = buildParentWakeupPrompt({
      childSessionId: "child-audit-brief",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "pcb-mark_brief_ready",
      role: "audit",
      gateAction: "mark_brief_ready",
      gatePhase: "p1_ready",
    });
    expect(markBriefToPcbOrch).toContain("eda_pcb_block_build");
    expect(markBriefToPcbOrch).not.toContain("eda_pcb_gate");
    expect(markBriefToPcbOrch).not.toContain('subsession(action="dispatch", role="pcb_floorplan")');
  });

  test("Block-First callbacks (block_ready / layout_feedback / review_landed / review_feedback) never emit phantom V4 gate tools and respect hasPendingDialog", async () => {
    const blockReadyMsg = buildParentWakeupPrompt({
      childSessionId: "child-bf-lay-1",
      childSessionName: "[PCB局部] T1-power",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "T1-power",
      moduleId: "T1-power",
      role: "pcb_layout",
      gateAction: "block_ready",
      verdict: "pass",
      summary: "模块拼块 T1-power 已构建落盘 · 8 件 · 填充率 68% · Micro-Judge 通过",
    });
    expect(blockReadyMsg).toContain("T1-power");
    expect(blockReadyMsg).toContain("eda_pcb_block_pack");
    expect(blockReadyMsg).not.toContain("eda_pcb_gate");

    const layoutFeedbackMsg = buildParentWakeupPrompt({
      childSessionId: "child-bf-lay-2",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "T2-mcu",
      moduleId: "T2-mcu",
      role: "pcb_layout",
      gateAction: "layout_feedback",
      verdict: "needs_review",
      summary: "局部成块子会话 (T2-mcu) 本轮已结束但尚未提交新拼块",
    });
    expect(layoutFeedbackMsg).toContain("本轮已回报");
    expect(layoutFeedbackMsg).toContain('action="message"');
    expect(layoutFeedbackMsg).toContain("ask_user");
    expect(layoutFeedbackMsg).not.toContain("已落盘至");
    expect(layoutFeedbackMsg).not.toContain("eda_pcb_gate");

    const reviewRejectMsg = buildParentWakeupPrompt({
      childSessionId: "child-bf-rev-1",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "stg-001",
      role: "pcb_review",
      gateAction: "review_feedback",
      verdict: "fail",
      summary: "沙箱暂存单 stg-001 终审未通过",
    });
    expect(reviewRejectMsg).toContain("审单已回报");
    expect(reviewRejectMsg).toContain("eda_pcb_block_pack");
    expect(reviewRejectMsg).toContain("cli.import_changes");
    expect(reviewRejectMsg).not.toContain("eda_pcb_gate");

    // Regression: audit under pcb_floorplan MUST branch on verdict=fail vs pass (never blindly run cli.import_changes on fail!)
    const fpAuditFail = buildParentWakeupPrompt({
      childSessionId: "child-fp-audit-fail",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "project-audit",
      role: "audit",
      auditScope: "project",
      verdict: "fail",
      summary: "原理图缺少去耦电容",
    });
    expect(fpAuditFail).toContain("严禁强行转板");
    expect(fpAuditFail).not.toContain('tool_id="cli.import_changes"');

    const fpAuditPass = buildParentWakeupPrompt({
      childSessionId: "child-fp-audit-pass",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "project-audit",
      role: "audit",
      auditScope: "project",
      verdict: "pass",
      summary: "原理图终审通过",
    });
    expect(fpAuditPass).toContain("cli.import_changes");

    // Regression: project audit under SCH orchestrator guides handoff_to_pcb
    const orchAuditPass = buildParentWakeupPrompt({
      childSessionId: "child-orch-audit-pass",
      parentSessionId: "root-sch-orch",
      parentRole: "orchestrator",
      taskId: "project-audit",
      role: "audit",
      auditScope: "project",
      verdict: "pass",
      summary: "全工程原理图终审通过",
    });
    expect(orchAuditPass).toContain("handoff_to_pcb");

    const reviewLandedMsg = buildParentWakeupPrompt({
      childSessionId: "child-bf-rev-2",
      parentSessionId: "root-pcb-orch",
      parentRole: "pcb_floorplan",
      taskId: "stg-002",
      role: "pcb_review",
      gateAction: "review_landed",
      verdict: "pass",
      summary: "实板详细 DRC 核验通过（0 错误）",
    });
    expect(reviewLandedMsg).toContain("已完成终审并落盘实板");
    expect(reviewLandedMsg).not.toContain("eda_pcb_gate");

    // Verify hasPendingDialog defers fallback wakeup while user is viewing ask_user card
    let dialogOpen = true;
    const woke: string[] = [];
    const emitRef: { fn: ((ev: { type: string }) => void) | null } = { fn: null };
    scheduleParentWakeup(
      {
        childSessionId: "child-dialog-guard",
        parentSessionId: "root-pcb-orch",
        parentRole: "pcb_floorplan",
        taskId: "stg-dialog",
        role: "pcb_review",
        gateAction: "review_landed",
        verdict: "pass",
      },
      {
        isChildLive: () => true,
        hasPendingDialog: () => dialogOpen,
        subscribeChild: (_id, fn) => {
          emitRef.fn = fn;
          return () => {
            emitRef.fn = null;
          };
        },
        getChildLastReply: async () => "已确认落盘",
        promptParent: async (_pid, msg) => {
          woke.push(msg);
        },
        fallbackDelayMs: 20,
        settleDebounceMs: 5,
        maxFallbackMs: 40,
      },
    );
    await new Promise((r) => setTimeout(r, 70));
    expect(woke.length).toBe(0);
    dialogOpen = false;
    emitRef.fn?.({ type: "agent_settled" });
    await new Promise((r) => setTimeout(r, 20));
    expect(woke.length).toBe(1);
  });

  test("F6: never fires fake completion callback while child process_state is still working, and includes live processState", async () => {
    const bus = new Emitter();
    const woke: string[] = [];
    let state: "working" | "idle" = "working";

    scheduleParentWakeup(
      {
        childSessionId: "child-long-routing",
        parentSessionId: "root-pcb-orch",
        parentRole: "pcb_floorplan",
        taskId: "stg-route",
        role: "pcb_review",
        gateAction: "review_landed",
        verdict: "pass",
        summary: "已落盘并继续跨块布线",
      },
      {
        isChildLive: () => true,
        getChildProcessState: () => state,
        subscribeChild: (_id, fn) => bus.on("ev", fn),
        getChildLastReply: async () => "全部 0 飞线 0 DRC 完工",
        promptParent: async (_pid, msg) => {
          woke.push(msg);
        },
        fallbackDelayMs: 25,
        settleDebounceMs: 5,
        maxFallbackMs: 40,
      },
    );

    // Even well past old maxFallbackMs, an actively working child must NOT wake parent prematurely!
    for (let i = 0; i < 4; i++) {
      await waitTicks(20);
      bus.emit("ev", { type: "tool_execution_update" } as unknown as PiEvent);
    }
    await waitTicks(60);
    expect(woke.length).toBe(0);

    // Once child actually settles -> wakes parent ONCE with process_state=idle
    state = "idle";
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks(20);
    expect(woke.length).toBe(1);
    expect(woke[0]).toContain("子会话当前状态：idle");
  });

  test("F7: absorbs transient agent_settled from CoT 32k circuit-breaker abort+auto-rerun (~50ms) without firing fake idle callback", async () => {
    const bus = new Emitter();
    const woke: string[] = [];
    let state: "working" | "idle" = "idle";

    scheduleParentWakeup(
      {
        ...BASE_PAYLOAD,
        childSessionId: "child-cot-rerun",
        role: "script",
        newStatus: "completed",
      },
      {
        isChildLive: () => true,
        getChildProcessState: () => state,
        subscribeChild: (_id, fn) => bus.on("ev", fn),
        getChildLastReply: async () => "真正收口完成",
        promptParent: async (_pid, msg) => {
          woke.push(msg);
        },
        fallbackDelayMs: 5000,
        settleDebounceMs: 120,
      },
    );

    // 1. CoT 32k circuit breaker aborts LLM -> transient agent_settled arrives
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    // 2. 50ms later, cot-guard triggers auto-rerun -> agent_start resumes working!
    await waitTicks(50);
    state = "working";
    bus.emit("ev", { type: "agent_start" } satisfies PiEvent);
    // 3. Wait past the 120ms settle window -> parent MUST NOT have been woken!
    await waitTicks(140);
    expect(woke.length).toBe(0);

    // 4. Child genuinely finishes its turn -> wakes parent cleanly ONCE
    state = "idle";
    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks(160);
    expect(woke.length).toBe(1);
    expect(woke[0]).toContain("真正收口完成");
  });

  test("formats script blocked escalation callback directing Orchestrator to fix blueprint and resync script via status", () => {
    const blockedPrompt = buildParentWakeupPrompt({
      childSessionId: "child-script-t1",
      childSessionName: "[脚本] T1-power: USB-C 5V 供电",
      parentSessionId: "parent-orch-1",
      taskId: "T1-power",
      role: "script",
      gateAction: "script_blocked",
      newStatus: "blocked",
      verdict: "blueprint_net_conflict",
      summary: "D3(SMF5.0A) 实测 1=C、2=A，但 circuit.yaml nets 表把 D3.2 挂 VBUS_5V ｜ 建议修法：改为 D3.1->VBUS_5V、D3.2->GND",
    });

    expect(blockedPrompt).toContain("施工阻塞上报");
    expect(blockedPrompt).toContain("blueprint_net_conflict");
    expect(blockedPrompt).toContain("未标记 completed");
    expect(blockedPrompt).toContain('eda_sync_module_blueprint(task_id="T1-power"');
    expect(blockedPrompt).toContain('session_id="child-script-t1"');
    expect(blockedPrompt).toContain("block_action='status'");
    expect(blockedPrompt).not.toContain("确认无遗留阻塞后向用户汇报验收结果");
  });
});
