import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as postSubsession } from "@/app/api/eda/subsession/route";
import { PcbWorkflowGuideBar } from "@/components/pcb/PcbWorkflowGuideBar";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { buildWorkflowStages } from "@/lib/eda/pcb-workflow";
import {
  fetchDaemonV4Health,
  inspectPcbWorkflowStatus,
  inspectPcbWorkflowStatusWithV4,
} from "@/lib/eda/pcb-workflow-server";
import { cleanPiEnv } from "@/lib/pi/env";
import {
  registerAgentIdentity,
  resolveControlSecret,
  revokeAgentIdentity,
} from "@/lib/pi/identityClient";
import {
  destroyClient,
  ensureClient,
  getSessionIdentityScope,
  setSessionIdentityScope,
  stopProcess,
} from "@/lib/pi/manager";
import { buildRoleSpawnConfig, type AgentRole } from "@/lib/pi/roles";
import {
  cleanupDbs,
  freshDb,
  installFakePi,
  makeTempDir,
  removeTempDir,
  uniqueId,
} from "./helpers/test-env";

function extractToolsList(role: AgentRole): string[] {
  const cfg = buildRoleSpawnConfig(role, process.cwd(), `test-${role}`);
  const idx = cfg.extraCliArgs.indexOf("--tools");
  expect(idx).toBeGreaterThanOrEqual(0);
  const raw = cfg.extraCliArgs[idx + 1] ?? "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const tempDirs: string[] = [];
const liveSessionIds: string[] = [];
let restoreFakePi: (() => void) | null = null;
let prevFetchBeforeTest: typeof globalThis.fetch | null = null;
const savedEnv: Record<string, string | undefined> = {
  EDA_CONTROL_SECRET: process.env.EDA_CONTROL_SECRET,
  EDA_DAEMON_URL: process.env.EDA_DAEMON_URL,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
};

function restoreEnvKey(key: keyof typeof savedEnv) {
  const prev = savedEnv[key];
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

beforeEach(() => {
  // Some happy-dom UI tests in the shared Bun process overwrite globalThis.fetch without restoring it.
  prevFetchBeforeTest = globalThis.fetch;
  if (typeof Bun !== "undefined" && typeof Bun.fetch === "function") {
    globalThis.fetch = Bun.fetch;
  }
});

afterEach(() => {
  for (const id of liveSessionIds.splice(0)) destroyClient(id);
  stopProcess(null);
  restoreFakePi?.();
  restoreFakePi = null;
  if (prevFetchBeforeTest) {
    globalThis.fetch = prevFetchBeforeTest;
    prevFetchBeforeTest = null;
  }
  restoreEnvKey("EDA_CONTROL_SECRET");
  restoreEnvKey("EDA_DAEMON_URL");
  restoreEnvKey("PI_CODING_AGENT_DIR");
});

afterAll(async () => {
  await cleanupDbs();
  for (const d of tempDirs.splice(0)) await removeTempDir(d);
});

describe("V4 per-role tool allowlists & spawn env security", () => {
  test("all 8 specialized roles include eda_agent_whoami and exact V4 tool allowlists", () => {
    const allEight: AgentRole[] = [
      "orchestrator",
      "selection",
      "script",
      "audit",
      "pcb_handoff",
      "pcb_floorplan",
      "pcb_layout",
      "pcb_review",
    ];
    for (const role of allEight) {
      const tools = extractToolsList(role);
      expect(tools).toContain("eda_agent_whoami");
    }

    const orch = extractToolsList("orchestrator");
    expect(orch).toContain("search_design_schemes");
    expect(orch).toContain("eda_pcb_gate");
    expect(orch).toContain("record_lesson_feedback");
    expect(orch).not.toContain("eda_render_schematic");
    expect(orch).not.toContain("eda_sch_audit");

    const sel = extractToolsList("selection");
    expect(sel).toContain("search_design_schemes");
    expect(sel).toContain("eda_sch_electrical_verify");
    expect(sel).not.toContain("eda_drc_check");
    expect(sel).not.toContain("eda_render_schematic");

    const script = extractToolsList("script");
    expect(script).toContain("eda_agent_whoami");
    expect(script).toContain("eda_sch_place");
    expect(script).toContain("eda_mutate");
    expect(script.some((t) => t.startsWith("eda_pcb_"))).toBe(false);

    // S4 unified SCH final audit + PCB handoff officer
    const audit = extractToolsList("audit");
    for (const expectedTool of [
      "eda_agent_whoami",
      "search_design_schemes",
      "search_subcircuits",
      "eda_sch_electrical_verify",
      "eda_sch_audit",
      "eda_sch_tidy",
      "eda_sch_connect",
      "eda_sch_edit",
      "eda_pcb_overview",
      "eda_pcb_handoff_scan",
      "eda_pcb_save_brief",
      "eda_pcb_constraints",
      "eda_pcb_workorder_reconcile",
      "eda_pcb_gate",
      "record_lesson_feedback",
    ]) {
      expect(audit).toContain(expectedTool);
    }
    expect(audit).not.toContain("eda_sch_place");
    expect(audit).not.toContain("eda_mutate");

    const handoff = extractToolsList("pcb_handoff");
    expect(handoff).toContain("search_design_schemes");
    expect(handoff).toContain("search_subcircuits");
    expect(handoff).toContain("eda_pcb_workorder_reconcile");
    expect(handoff).toContain("eda_pcb_gate");
    expect(handoff).not.toContain("eda_mutate");
    expect(handoff).not.toContain("eda_sch_place");

    const floorplan = extractToolsList("pcb_floorplan");
    expect(floorplan).toContain("eda_pcb_floorplan_draft");
    expect(floorplan).toContain("eda_pcb_workorder_reconcile");
    expect(floorplan).toContain("eda_pcb_gate");
    expect(floorplan).not.toContain("eda_mutate");

    const layout = extractToolsList("pcb_layout");
    expect(layout).toContain("eda_pcb_ticket_context");
    expect(layout).toContain("eda_pcb_passive_array_plan");
    expect(layout).toContain("eda_pcb_gate");
    expect(layout).not.toContain("eda_mutate");

    const review = extractToolsList("pcb_review");
    expect(review).toContain("eda_pcb_gate");
    expect(review).toContain("record_lesson_feedback");
    expect(review).not.toContain("eda_mutate");
  });

  test("buildRoleSpawnConfig propagates identity/module/epoch env and never leaks EDA_CONTROL_SECRET", () => {
    process.env.EDA_CONTROL_SECRET = "super-secret-control-plane-key";

    const cfg = buildRoleSpawnConfig("pcb_layout", process.cwd(), "sess-pcb-1", null, {
      identityToken: "signed.jwt.token.abc",
      moduleId: "M1_MCU",
      dispatchEpoch: 4,
    });

    expect(cfg.extraEnv.EDA_AGENT_ROLE).toBe("pcb_layout");
    expect(cfg.extraEnv.EDA_SESSION_ID).toBe("sess-pcb-1");
    expect(cfg.extraEnv.EDA_IDENTITY_TOKEN).toBe("signed.jwt.token.abc");
    expect(cfg.extraEnv.EDA_MODULE_ID).toBe("M1_MCU");
    expect(cfg.extraEnv.EDA_DISPATCH_EPOCH).toBe("4");
    expect(cfg.extraEnv.EDA_ASK_USER_BATCH).toBe("1");

    // Neutralized even under naive `{ ...process.env, ...cfg.extraEnv }` merges
    expect(cfg.extraEnv.EDA_CONTROL_SECRET).toBe("");
    const naiveMerged = { ...process.env, ...cfg.extraEnv };
    expect(naiveMerged.EDA_CONTROL_SECRET).toBe("");
    expect(naiveMerged.EDA_CONTROL_SECRET).not.toContain("super-secret");

    // cleanPiEnv completely strips EDA_CONTROL_SECRET
    const cleaned = cleanPiEnv();
    expect(cleaned.EDA_CONTROL_SECRET).toBeUndefined();

    // Omitting optional identity/scope leaves env keys absent
    const bare = buildRoleSpawnConfig("script", process.cwd(), "sess-sch-1", "P1_Main", {
      identityToken: "",
      moduleId: null,
      dispatchEpoch: 0,
    });
    expect(bare.extraEnv.EDA_IDENTITY_TOKEN).toBeUndefined();
    expect(bare.extraEnv.EDA_MODULE_ID).toBeUndefined();
    expect(bare.extraEnv.EDA_DISPATCH_EPOCH).toBeUndefined();
    expect(bare.extraEnv.EDA_CONTROL_SECRET).toBe("");
  });
});

describe("identityClient control-plane registration & revocation", () => {
  test("resolveControlSecret prefers env over file and returns null when absent", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-secret-"));
    tempDirs.push(dir);
    delete process.env.EDA_CONTROL_SECRET;
    expect(resolveControlSecret(dir)).toBeNull();

    fs.writeFileSync(path.join(dir, ".control-secret"), "  file-secret-123 \n", "utf8");
    expect(resolveControlSecret(dir)).toBe("file-secret-123");

    process.env.EDA_CONTROL_SECRET = "  env-secret-999  ";
    expect(resolveControlSecret(dir)).toBe("env-secret-999");
  });

  test("registerAgentIdentity & revokeAgentIdentity authenticate with x-eda-control-secret and degrade gracefully when offline", async () => {
    const received: Array<{ path: string; secret: string | null; body: Record<string, unknown> }> =
      [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const secret = req.headers.get("x-eda-control-secret");
        const body = (await req.json()) as Record<string, unknown>;
        received.push({ path: url.pathname, secret, body });
        if (secret !== "valid-secret-xyz") {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        if (url.pathname === "/api/agent/identity/register") {
          return Response.json({
            ok: true,
            identityToken: `tok-${String(body.sessionId)}-${String(body.role)}`,
          });
        }
        if (url.pathname === "/api/agent/identity/revoke") {
          return Response.json({ ok: true, revoked: true });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    try {
      const daemonUrl = `http://127.0.0.1:${server.port}`;

      // Valid secret -> 200 with identityToken
      process.env.EDA_CONTROL_SECRET = "valid-secret-xyz";
      const reg = await registerAgentIdentity({
        daemonUrl,
        sessionId: "sess-id-1",
        role: "pcb_layout",
        cwd: "E:/proj",
        moduleId: "M2_POWER",
        dispatchEpoch: 2,
      });
      expect(reg.ok).toBe(true);
      expect(reg.identityToken).toBe("tok-sess-id-1-pcb_layout");
      expect(received[0]).toEqual({
        path: "/api/agent/identity/register",
        secret: "valid-secret-xyz",
        body: {
          sessionId: "sess-id-1",
          role: "pcb_layout",
          cwd: "E:/proj",
          moduleId: "M2_POWER",
          dispatchEpoch: 2,
        },
      });

      // Revoke -> 200 true
      const revoked = await revokeAgentIdentity({ daemonUrl, sessionId: "sess-id-1" });
      expect(revoked).toBe(true);
      expect(received[1]).toEqual({
        path: "/api/agent/identity/revoke",
        secret: "valid-secret-xyz",
        body: { sessionId: "sess-id-1" },
      });

      // Wrong secret -> graceful { ok: false, error }
      process.env.EDA_CONTROL_SECRET = "wrong-secret";
      const bad = await registerAgentIdentity({
        daemonUrl,
        sessionId: "sess-id-2",
        role: "audit",
      });
      expect(bad.ok).toBe(false);
      expect(bad.error).toContain("unauthorized");

      // Missing secret -> graceful degradation with zero crash
      delete process.env.EDA_CONTROL_SECRET;
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-nosecret-"));
      tempDirs.push(emptyDir);
      const noSec = await registerAgentIdentity({
        daemonUrl,
        piHome: emptyDir,
        sessionId: "sess-id-3",
        role: "script",
      });
      expect(noSec.ok).toBe(false);
      expect(await revokeAgentIdentity({ daemonUrl, piHome: emptyDir, sessionId: "sess-id-3" })).toBe(
        false,
      );
    } finally {
      server.stop(true);
    }

    // Offline daemon -> graceful degradation (never throws)
    process.env.EDA_CONTROL_SECRET = "valid-secret-xyz";
    const offline = await registerAgentIdentity({
      daemonUrl: "http://127.0.0.1:1",
      sessionId: "sess-offline",
      role: "orchestrator",
      timeoutMs: 300,
    });
    expect(offline.ok).toBe(false);
    expect(typeof offline.error).toBe("string");
  });
});

describe("manager & subsession V4 PCB workorder integration", () => {
  beforeEach(async () => {
    await freshDb();
    restoreFakePi = installFakePi();
  });

  test("manager registers identity with moduleId/dispatchEpoch, strips EDA_CONTROL_SECRET, and revokes on stop", async () => {
    const events: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        events.push({ path: url.pathname, body });
        if (url.pathname === "/api/agent/identity/register") {
          return Response.json({ ok: true, identityToken: "signed-live-token-777" });
        }
        if (url.pathname === "/api/agent/identity/revoke") {
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    try {
      process.env.EDA_DAEMON_URL = `http://127.0.0.1:${server.port}`;
      process.env.EDA_CONTROL_SECRET = "manager-control-secret";

      const cwd = await makeTempDir();
      tempDirs.push(cwd);
      const id = uniqueId("pcb");
      const now = Date.now();
      (await getDb())
        .insert(sessionsTable)
        .values({
          id,
          name: "[PCB局部] M_PWR",
          cwd,
          designDomain: "pcb",
          agentRole: "pcb_layout",
          createdAt: now,
          updatedAt: now,
        })
        .run();
      liveSessionIds.push(id);

      setSessionIdentityScope(id, { moduleId: "M_PWR", dispatchEpoch: 3 });
      const client = await ensureClient(id);

      expect(client.alive).toBe(true);
      expect(client.spawnEnv?.EDA_IDENTITY_TOKEN).toBe("signed-live-token-777");
      expect(client.spawnEnv?.EDA_MODULE_ID).toBe("M_PWR");
      expect(client.spawnEnv?.EDA_DISPATCH_EPOCH).toBe("3");
      expect(client.spawnEnv?.EDA_CONTROL_SECRET).toBeUndefined();

      expect(events.some((e) => e.path === "/api/agent/identity/register" && e.body.moduleId === "M_PWR" && e.body.dispatchEpoch === 3)).toBe(
        true,
      );

      expect(stopProcess(id)).toBe(true);
      // Wait briefly for fire-and-forget revoke POST to arrive
      for (let i = 0; i < 40 && !events.some((e) => e.path === "/api/agent/identity/revoke"); i++) {
        await Bun.sleep(15);
      }
      expect(
        events.some((e) => e.path === "/api/agent/identity/revoke" && e.body.sessionId === id),
      ).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("subsession route dispatches pcb_layout with gate context + scope injection + dual RAG recall, and S4 unified audit", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        calls.push({ path: url.pathname, body });

        if (url.pathname === "/api/agent/identity/register") {
          return Response.json({ ok: true, identityToken: `tok-${String(body.sessionId)}` });
        }
        if (url.pathname === "/api/agent/identity/revoke") {
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/eda/pcb/gate/status") {
          return Response.json({
            ok: true,
            snapshot: {
              phase: "p2_local_layout",
              floorplanLocked: true,
              boardRevision: "rev-42",
              modules: [
                {
                  moduleId: "M1_BUCK",
                  archetype: "power_loop",
                  refs: ["U1", "L1", "C1", "C2"],
                  regionBoxMm: { minXMm: 10, minYMm: 5, maxXMm: 35, maxYMm: 25 },
                  status: "running",
                  dispatchEpoch: 5,
                },
              ],
            },
          });
        }
        if (url.pathname === "/api/knowledge/dispatch-recall") {
          return Response.json({
            ok: true,
            parts: [],
            modules: [],
            lessons: [
              {
                lesson_id: "L-PWR-01",
                kind: "pitfall",
                title: "Buck SW 节点面积最小化",
                severity: "blocker",
                pitfall: "SW 节点过长会引发辐射 EMI",
                remedy: "将 L1 与续流环路紧贴 U1 SW 引脚",
              },
            ],
          });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    try {
      process.env.EDA_DAEMON_URL = `http://127.0.0.1:${server.port}`;
      process.env.EDA_CONTROL_SECRET = "subsession-secret";
      const cwd = await makeTempDir();
      tempDirs.push(cwd);

      // 1. Missing module_id for pcb_layout -> 400
      const badReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dispatch", role: "pcb_layout", cwd }),
      });
      const badRes = await postSubsession(badReq);
      expect(badRes.status).toBe(400);

      // 2. Valid pcb_layout dispatch with parent + identity -> fetches gate status, binds scope, recalls RAG
      const orchParent = await control.sessions.create({
        name: "[编排] PCB测试父会话",
        cwd,
        agentRole: "orchestrator",
      });
      liveSessionIds.push(orchParent.session.id);

      const layoutReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dispatch",
          role: "pcb_layout",
          module_id: "M1_BUCK",
          parent_session_id: orchParent.session.id,
          cwd,
          identity: { projectUuid: "proj-1", pcbUuid: "pcb-1" },
          brief: "优先压缩 Buck 功率环",
        }),
      });
      const layoutRes = await postSubsession(layoutReq);
      expect(layoutRes.status).toBe(200);
      const layoutEnv = (await layoutRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      expect(layoutEnv.ok).toBe(true);
      const layoutJson = layoutEnv.data;
      expect(layoutJson.ok).toBe(true);
      expect(layoutJson.role).toBe("pcb_layout");
      expect(layoutJson.module_id).toBe("M1_BUCK");
      expect(layoutJson.dispatch_epoch).toBe(5);
      expect(layoutJson.gate_phase).toBe("p2_local_layout");
      expect(layoutJson.locked_refs).toEqual(["U1", "L1", "C1", "C2"]);
      const childId = String(layoutJson.session_id);
      liveSessionIds.push(childId);

      // Scope persisted in manager for spawned process & future respawns
      expect(getSessionIdentityScope(childId)).toEqual({
        moduleId: "M1_BUCK",
        dispatchEpoch: 5,
      });

      // Verify daemon calls: gate status, dispatch-recall, and identity/register with scope
      expect(calls.some((c) => c.path === "/api/eda/pcb/gate/status")).toBe(true);
      expect(calls.some((c) => c.path === "/api/knowledge/dispatch-recall")).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.path === "/api/agent/identity/register" &&
            c.body.sessionId === childId &&
            c.body.moduleId === "M1_BUCK" &&
            c.body.dispatchEpoch === 5,
        ),
      ).toBe(true);

      // Verify the prompt actually delivered to the pcb_layout child contains V4 instructions + RAG recall
      const layoutMsgs = await control.sessions.getMessages(childId);
      const layoutPromptText = JSON.stringify(layoutMsgs.messages);
      expect(layoutPromptText).toContain("eda_agent_whoami");
      expect(layoutPromptText).toContain("eda_pcb_ticket_context");
      expect(layoutPromptText).toContain("region_box");
      expect(layoutPromptText).toContain("U1, L1, C1, C2");
      expect(layoutPromptText).toContain("Buck SW 节点面积最小化");

      // 2b. Verify PCB notify_parent triggers automatic parent wakeup with PCB role & gate metadata
      const notifyReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "notify_parent",
          session_id: childId,
          parent_session_id: orchParent.session.id,
          cwd,
          role: "pcb_layout",
          module_id: "M1_BUCK",
          dispatch_epoch: 5,
          gate_action: "complete_local",
          gate_phase: "p3_trunk_routing",
          summary: "M1_BUCK 局部调优完成并导出摘要",
        }),
      });
      const notifyRes = await postSubsession(notifyReq);
      expect(notifyRes.status).toBe(200);
      const notifyEnv = (await notifyRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      expect(notifyEnv.ok).toBe(true);
      expect(notifyEnv.data.ok).toBe(true);
      expect(notifyEnv.data.notified).toBe(true);
      expect(notifyEnv.data.role).toBe("pcb_layout");
      expect(notifyEnv.data.parent_session_id).toBe(orchParent.session.id);

      // 3. S4 unified audit dispatch with project scope mentions both audit-report.md and pcb-brief.yaml
      const auditReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dispatch",
          role: "audit",
          audit_scope: "project",
          cwd,
        }),
      });
      const auditRes = await postSubsession(auditReq);
      expect(auditRes.status).toBe(200);
      const auditEnv = (await auditRes.json()) as {
        ok: boolean;
        data: Record<string, unknown>;
      };
      expect(auditEnv.ok).toBe(true);
      const auditJson = auditEnv.data;
      expect(auditJson.ok).toBe(true);
      expect(auditJson.role).toBe("audit");
      expect(auditJson.audit_scope).toBe("project");
      const auditSessionId = String(auditJson.session_id);
      liveSessionIds.push(auditSessionId);

      const auditMsgs = await control.sessions.getMessages(auditSessionId);
      const auditPromptText = JSON.stringify(auditMsgs.messages);
      expect(auditPromptText).toContain("audit-report.md");
      expect(auditPromptText).toContain("pcb-brief.yaml");
      expect(auditPromptText).toContain("eda_pcb_handoff_scan");
      expect(auditPromptText).toContain("eda_pcb_save_brief");
    } finally {
      server.stop(true);
    }
  });
});

describe("pcb-workflow V4 enrichment & backwards compatibility", () => {
  test("buildWorkflowStages preserves 5-stage contract and reflects V4 capabilities", () => {
    const snap = buildWorkflowStages(
      {
        handoffMtime: 1000,
        floorplanMtime: null,
        moduleFilesCount: 0,
        latestModuleMtime: null,
        trunkMtime: null,
        reviewMtime: null,
        hasConstraints: true,
      },
      "E:/demo",
      { neuralReady: true, rustCoreReady: true, gatePhase: "p1_floorplan" },
    );

    expect(snap.completedCount).toBe(1);
    expect(snap.recommendedStage).toBe("floorplan");
    expect(snap.stages.map((s) => s.index)).toEqual([1, 2, 3, 4, 5]);
    expect(snap.stages[0].agentTask).toContain("S4");
    expect(snap.stages[1].agentTask).toContain("Macro");
    expect(snap.stages[1].agentTask).toContain("互斥工单");
    expect(snap.stages[2].agentTask).toContain("2A");
    expect(snap.stages[2].agentTask).toContain("2B");
    expect(snap.stages[2].agentTask).toContain("2C");
    expect(snap.stages[3].agentTask).toContain("保护盒");
    expect(snap.stages[4].agentTask).toContain("lessons/feedback");
    expect(snap.stages[4].agentTask).toContain("勾选回派");
    expect(snap.v4Runtime).toEqual({
      neuralReady: true,
      rustCoreReady: true,
      gatePhase: "p1_floorplan",
    });

    const html = renderToStaticMarkup(
      React.createElement(PcbWorkflowGuideBar, {
        cwd: "E:/demo",
        sessions: [],
        activeSessionId: "s-1",
        activeRole: "pcb_floorplan",
        onOpenSession: () => {},
        onCreateRoleSession: () => {},
        initialSnapshot: snap,
      }),
    );
    expect(html).toContain("Rust 核就绪");
    expect(html).toContain("神经引擎就绪");
    expect(html).toContain("p1_floorplan");
  });

  test("fetchDaemonV4Health & inspectPcbWorkflowStatusWithV4 enrich live health and fall back gracefully when offline", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v4-wf-"));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, ".eda-agent"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".eda-agent", "pcb-brief.yaml"), "version: 1\n", "utf8");

    const syncSnap = inspectPcbWorkflowStatus(dir);
    expect(syncSnap.completedCount).toBe(1);
    expect(syncSnap.v4Runtime).toBeUndefined();

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/eda/neural/status") {
          return Response.json({ ok: true, enabled: true, runtimeReady: true, models: [] });
        }
        if (url.pathname === "/api/eda/pcb/rust-core/status") {
          return Response.json({ ok: true, available: true, workerAlive: true });
        }
        if (url.pathname === "/api/eda/pcb/gate/status") {
          return Response.json({ ok: true, snapshot: { phase: "p2_local_layout" } });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    try {
      const daemonUrl = `http://127.0.0.1:${server.port}`;
      const live = await inspectPcbWorkflowStatusWithV4(dir, { daemonUrl, timeoutMs: 1000 });
      expect(live.completedCount).toBe(1);
      expect(live.recommendedStage).toBe("floorplan");
      expect(live.v4Runtime).toEqual({
        neuralReady: true,
        rustCoreReady: true,
        gatePhase: "p2_local_layout",
      });
    } finally {
      server.stop(true);
    }

    // Offline daemon returns null gracefully and keeps base snapshot intact
    const offlineHealth = await fetchDaemonV4Health("http://127.0.0.1:1", { timeoutMs: 250 });
    expect(offlineHealth).toBeNull();
    const offlineSnap = await inspectPcbWorkflowStatusWithV4(dir, {
      daemonUrl: "http://127.0.0.1:1",
      timeoutMs: 250,
    });
    expect(offlineSnap.completedCount).toBe(1);
    expect(offlineSnap.v4Runtime).toBeUndefined();
  });
});

describe("Per-role Prompt × roles.ts × eda-tools/index.ts CI parity (P1-1 & P1-2)", () => {
  const AGENT_ASSETS_DIR = path.resolve(import.meta.dir, "..", "..", "agent-assets");
  const PROMPTS_DIR = path.join(AGENT_ASSETS_DIR, "prompts");
  const EDA_TOOLS_INDEX = path.join(AGENT_ASSETS_DIR, "extensions", "eda-tools", "index.ts");

  const SPECIALIZED_ROLE_PROMPTS: ReadonlyArray<{ role: AgentRole; promptFile: string }> = [
    { role: "orchestrator", promptFile: "orchestrator.md" },
    { role: "selection", promptFile: "selection.md" },
    { role: "script", promptFile: "script.md" },
    { role: "audit", promptFile: "audit.md" },
    { role: "pcb_handoff", promptFile: "pcb-handoff.md" },
    { role: "pcb_floorplan", promptFile: "pcb-floorplan.md" },
    { role: "pcb_layout", promptFile: "pcb-layout.md" },
    { role: "pcb_review", promptFile: "pcb-review.md" },
  ];

  // Explicit negative prohibitions in prompts (tools referenced ONLY to forbid calling them)
  const PROHIBITED_PROMPT_TOOL_MENTIONS: Partial<Record<AgentRole, Record<string, RegExp>>> = {
    orchestrator: {
      eda_render_schematic: /不在主会话重复[^\n]*`eda_render_schematic`/,
      eda_sch_audit: /不在主会话重复[^\n]*`eda_sch_audit`/,
    },
  };

  function guardAllowsRole(cond: string | null, role: AgentRole): boolean {
    if (!cond) return true;
    if (cond.includes('AGENT_ROLE.startsWith("pcb_")') && role.startsWith("pcb_")) {
      return true;
    }
    const roleMatches = cond.matchAll(/AGENT_ROLE\s*===\s*["']([a-z0-9_]+)["']/g);
    for (const m of roleMatches) {
      if (m[1] === role) return true;
    }
    return false;
  }

  function parseRegisteredExtensionTools(): {
    allTools: Set<string>;
    toolsByRole: Map<AgentRole, Set<string>>;
  } {
    const src = fs.readFileSync(EDA_TOOLS_INDEX, "utf8");
    const lines = src.split(/\r?\n/);
    const allTools = new Set<string>();
    const toolsByRole = new Map<AgentRole, Set<string>>();
    for (const { role } of SPECIALIZED_ROLE_PROMPTS) {
      toolsByRole.set(role, new Set<string>(["read"]));
    }

    let currentIfCond: string | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^  if\s*\(/.test(line)) {
        let block = line;
        let j = i;
        while (!block.includes("{") && j + 1 < lines.length) {
          j++;
          block += " " + lines[j].trim();
        }
        const m = block.match(/^  if\s*\((.*)\)\s*\{/);
        currentIfCond = m ? m[1] : null;
      } else if (/^  \}/.test(line)) {
        currentIfCond = null;
      }

      const nameMatch = line.match(/^\s*name:\s*["'`]([a-z0-9_]+)["'`],/);
      if (nameMatch) {
        const prevWindow = lines.slice(Math.max(0, i - 4), i);
        const regLine = prevWindow.find((l) => l.includes("pi.registerTool"));
        if (regLine) {
          const toolName = nameMatch[1];
          allTools.add(toolName);
          const indent = (regLine.match(/^(\s*)/)?.[1] ?? "").length;
          const activeGuard = indent >= 4 ? currentIfCond : null;
          for (const { role } of SPECIALIZED_ROLE_PROMPTS) {
            if (guardAllowsRole(activeGuard, role)) {
              toolsByRole.get(role)!.add(toolName);
            }
          }
        }
      }
    }

    return { allTools, toolsByRole };
  }

  function extractPromptToolRefs(
    promptText: string,
    knownTools: Set<string>,
  ): { referencedTools: string[]; unknownToolLikeRefs: string[] } {
    const referenced = new Set<string>();
    for (const tool of knownTools) {
      if (tool === "read") {
        if (/`read(\(|`)/.test(promptText)) referenced.add("read");
      } else if (new RegExp(`(?<![a-zA-Z0-9_])${tool}(?![a-zA-Z0-9_])`).test(promptText)) {
        referenced.add(tool);
      }
    }

    const unknown = new Set<string>();
    const backtickToolMatches = promptText.matchAll(/`([a-z][a-z0-9_]+)(?:\([^`]*\))?`/g);
    for (const m of backtickToolMatches) {
      const id = m[1];
      if (
        /^(?:eda_|search_|record_|query_|fetch_|ocr_|instantiate_|update_plan|submit_artifact|ask_user|web_search|subsession)/.test(
          id,
        ) &&
        !knownTools.has(id)
      ) {
        unknown.add(id);
      }
    }

    return {
      referencedTools: [...referenced].sort(),
      unknownToolLikeRefs: [...unknown].sort(),
    };
  }

  function createPiHomeWithFlags(flags: { vision: boolean; ocr: boolean; memory: boolean }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-parity-pihome-"));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "tools-config.json"),
      JSON.stringify({
        vision: { enabled: flags.vision },
        ocr: { enabled: flags.ocr },
        memory: { enabled: flags.memory },
      }),
      "utf8",
    );
    return dir;
  }

  test("all 8 role prompts match eda-tools/index.ts registrations and roles.ts --tools allowlists (P1-1)", () => {
    const { allTools: extensionTools, toolsByRole } = parseRegisteredExtensionTools();
    expect(extensionTools.size).toBeGreaterThanOrEqual(50);
    const knownTools = new Set<string>(["read", ...extensionTools]);

    const allEnabledPiHome = createPiHomeWithFlags({ vision: true, ocr: true, memory: true });
    process.env.PI_CODING_AGENT_DIR = allEnabledPiHome;

    for (const { role, promptFile } of SPECIALIZED_ROLE_PROMPTS) {
      const promptPath = path.join(PROMPTS_DIR, promptFile);
      expect(fs.existsSync(promptPath)).toBe(true);
      const promptText = fs.readFileSync(promptPath, "utf8");
      const { referencedTools, unknownToolLikeRefs } = extractPromptToolRefs(promptText, knownTools);

      // Every tool-like backticked reference must be a real registered tool (or Pi core `read`)
      expect(unknownToolLikeRefs).toEqual([]);
      expect(referencedTools.length).toBeGreaterThan(0);

      const allowlist = new Set(extractToolsList(role));
      const extRoleTools = toolsByRole.get(role)!;
      const prohibited = PROHIBITED_PROMPT_TOOL_MENTIONS[role] ?? {};

      for (const tool of referencedTools) {
        expect(knownTools.has(tool)).toBe(true);

        if (tool in prohibited) {
          expect(promptText).toMatch(prohibited[tool]!);
          expect(allowlist.has(tool)).toBe(false);
          continue;
        }

        expect(
          allowlist.has(tool),
          `[${role}] prompt ${promptFile} references \`${tool}\`, which is missing from roles.ts --tools allowlist`,
        ).toBe(true);
        expect(
          extRoleTools.has(tool),
          `[${role}] prompt ${promptFile} references \`${tool}\`, which is not registered for role "${role}" in eda-tools/index.ts`,
        ).toBe(true);
      }
    }

    // Explicit P1-1 regression assertion: pcb_handoff includes search_subcircuits without write tools
    const handoffAllEnabled = extractToolsList("pcb_handoff");
    expect(handoffAllEnabled).toContain("search_subcircuits");
    expect(handoffAllEnabled).toContain("search_design_schemes");
    for (const forbidden of [
      "eda_sch_place",
      "eda_sch_edit",
      "eda_mutate",
      "eda_pcb_trial_edit",
      "eda_pcb_voxel_plan",
      "eda_pcb_export_module_digest",
      "eda_pcb_save_floorplan",
      "eda_pcb_trunk_route_preview",
      "eda_pcb_full_audit",
    ]) {
      expect(handoffAllEnabled).not.toContain(forbidden);
    }

    // Verify P1-1 also holds under default capability flags (vision=false, ocr=false, memory=true)
    process.env.PI_CODING_AGENT_DIR = createPiHomeWithFlags({ vision: false, ocr: false, memory: true });
    const handoffDefault = extractToolsList("pcb_handoff");
    expect(handoffDefault).toContain("search_subcircuits");
    expect(handoffDefault).not.toContain("eda_analyze_image");
  });

  test("flag-gated tools (eda_analyze_image, ocr_datasheet_pages, search_parts_memory) are strictly conditional with deterministic fallbacks in prompts (P1-2)", () => {
    const { allTools: extensionTools } = parseRegisteredExtensionTools();
    const knownTools = new Set<string>(["read", ...extensionTools]);

    // 1. Default flags: visionEnabled=false, ocrEnabled=false, memoryEnabled=true
    process.env.PI_CODING_AGENT_DIR = createPiHomeWithFlags({ vision: false, ocr: false, memory: true });

    let visionPromptCount = 0;
    let ocrPromptCount = 0;

    for (const { role, promptFile } of SPECIALIZED_ROLE_PROMPTS) {
      const allowlist = new Set(extractToolsList(role));
      expect(allowlist.has("eda_analyze_image")).toBe(false);
      expect(allowlist.has("ocr_datasheet_pages")).toBe(false);

      const promptText = fs.readFileSync(path.join(PROMPTS_DIR, promptFile), "utf8");
      const { referencedTools } = extractPromptToolRefs(promptText, knownTools);

      if (referencedTools.includes("eda_analyze_image")) {
        visionPromptCount++;
        const visionLines = promptText
          .split(/\r?\n/)
          .filter((l) => l.includes("eda_analyze_image"))
          .join("\n");
        // Must explicitly instruct checking eda_agent_whoami / active tools, vision enabled gating, and disabled fallback
        expect(visionLines).toMatch(/vision|视觉/i);
        expect(visionLines).toMatch(/eda_agent_whoami|可用工具/);
        expect(visionLines).toMatch(/开启|可用时/);
        expect(visionLines).toMatch(/未开启/);
        expect(visionLines).toMatch(
          /eda_pcb_handoff_scan|eda_schematic_summary|eda_netlist_query|eda_pcb_inspect_selection|eda_pcb_voxel_map|eda_pcb_preview_copper/,
        );
        // Must never keep legacy unconditional vision call phrasing
        expect(promptText).not.toContain("纯文本模型把 `local_path` 交 `eda_analyze_image`");
        expect(promptText).not.toContain("纯文本模型交 `eda_analyze_image`");
      }

      if (referencedTools.includes("ocr_datasheet_pages")) {
        ocrPromptCount++;
        const ocrLines = promptText
          .split(/\r?\n/)
          .filter((l) => l.includes("ocr_datasheet_pages"))
          .join("\n");
        expect(ocrLines).toMatch(/ocr/i);
        expect(ocrLines).toMatch(/eda_agent_whoami|可用工具/);
        expect(ocrLines).toMatch(/开启|可用时/);
        expect(ocrLines).toMatch(/未开启/);
      }
    }

    expect(visionPromptCount).toBeGreaterThanOrEqual(2);
    expect(ocrPromptCount).toBeGreaterThanOrEqual(1);

    // 2. Memory disabled: visionEnabled=false, ocrEnabled=false, memoryEnabled=false
    process.env.PI_CODING_AGENT_DIR = createPiHomeWithFlags({ vision: false, ocr: false, memory: false });

    let memoryPromptCount = 0;
    for (const { role, promptFile } of SPECIALIZED_ROLE_PROMPTS) {
      const allowlist = new Set(extractToolsList(role));
      expect(allowlist.has("search_parts_memory")).toBe(false);

      const promptText = fs.readFileSync(path.join(PROMPTS_DIR, promptFile), "utf8");
      const { referencedTools } = extractPromptToolRefs(promptText, knownTools);
      if (referencedTools.includes("search_parts_memory")) {
        memoryPromptCount++;
        const memLines = promptText
          .split(/\r?\n/)
          .filter((l) => l.includes("search_parts_memory"))
          .join("\n");
        expect(memLines).toMatch(/开启|可用时/);
        expect(memLines).toMatch(/未开启|跳过/);
      }
    }
    expect(memoryPromptCount).toBeGreaterThanOrEqual(4);
  });
});
