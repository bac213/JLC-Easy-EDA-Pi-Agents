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
    expect(calls[0].message).toContain("eda_drc_check");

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
    expect(handoffPrompt).toContain('role="pcb_floorplan"');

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
    expect(lockPrompt).toContain('role="pcb_layout"');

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
    expect(layoutMidPrompt).toContain("mod_ic_star (dispatchEpoch=1)");
    expect(layoutMidPrompt).toContain("不要轮询");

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
    expect(layoutAllDonePrompt).toContain("p3_trunk_routing");
    expect(layoutAllDonePrompt).toContain('role="pcb_floorplan"');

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
    expect(trunkBlockedPrompt).toContain("pcb_layout");

    const trunkDonePrompt = buildParentWakeupPrompt({
      childSessionId: "child-pcb-trunk2",
      parentSessionId: "parent-orch-1",
      taskId: "pcb-complete_trunk",
      role: "pcb_floorplan",
      gateAction: "complete_trunk",
      gatePhase: "p4_review",
    });
    expect(trunkDonePrompt).toContain('role="pcb_review"');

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
    expect(reviewDispatchPrompt).toContain("严禁静默自动回派");
    expect(reviewDispatchPrompt).toContain("ask_user");
    expect(reviewDispatchPrompt).toContain("confirm_redispatch");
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
    expect(reviewPassedPrompt).toContain("制板准备就绪");
  });
});
