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
  if (globalThis.__pinionPendingParentWakeups) {
    for (const pending of globalThis.__pinionPendingParentWakeups.values()) {
      pending.cancel();
    }
    globalThis.__pinionPendingParentWakeups.clear();
  }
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
    expect(orch).not.toContain("eda_pcb_gate");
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
      "record_lesson_feedback",
    ]) {
      expect(audit).toContain(expectedTool);
    }
    expect(audit).not.toContain("eda_pcb_workorder_reconcile");
    expect(audit).not.toContain("eda_pcb_gate");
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
    expect(floorplan).toContain("eda_pcb_set_board_outline");
    expect(floorplan).toContain("eda_pcb_block_build");
    expect(floorplan).toContain("eda_pcb_block_pack");
    expect(floorplan).toContain("eda_pcb_tool_run");
    expect(floorplan).toContain("subsession");
    expect(floorplan).not.toContain("eda_pcb_patch");
    expect(floorplan).not.toContain("eda_pcb_floorplan_draft");
    expect(floorplan).not.toContain("eda_pcb_gate");
    expect(floorplan).not.toContain("eda_mutate");

    const layout = extractToolsList("pcb_layout");
    expect(layout).toContain("eda_pcb_block_build");
    expect(layout).toContain("eda_pcb_tool_run");
    expect(layout).toContain("eda_pcb_tool_save");
    expect(layout).not.toContain("eda_pcb_patch");
    expect(layout).not.toContain("eda_pcb_block_pack");
    expect(layout).not.toContain("eda_pcb_ticket_context");
    expect(layout).not.toContain("eda_pcb_gate");
    expect(layout).not.toContain("eda_mutate");

    const review = extractToolsList("pcb_review");
    expect(review).toContain("eda_pcb_patch");
    expect(review).toContain("eda_pcb_dfm_check");
    expect(review).toContain("eda_pcb_simulate");
    expect(review).not.toContain("eda_pcb_block_pack");
    expect(review).not.toContain("eda_pcb_tool_save");
    expect(review).toContain("eda_pcb_tool_run");
    expect(review).toContain("eda_schematic_summary");
    expect(review).toContain("eda_netlist_query");
    expect(review).toContain("record_lesson_feedback");
    expect(review).not.toContain("eda_pcb_gate");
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

  test("subsession route dispatches pcb_layout with lean Block-First scope injection + dual RAG recall, and S4 unified audit", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body =
          req.method === "GET" || req.method === "HEAD"
            ? {}
            : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
        calls.push({ path: url.pathname, body });

        if (url.pathname === "/api/workflow/plan") {
          return Response.json({
            ok: true,
            plan: {
              project: "Demo",
              version: 1,
              tasks: [
                { id: "T1-power", module: "Power", target_page: "P1_Power", status: "completed", depends_on: [], gate_mode: "after_completed" },
                { id: "T2-ldo", module: "LDO", target_page: "P1_Power", status: "completed", depends_on: [], gate_mode: "after_completed" },
                { id: "T3-mcu", module: "MCU", target_page: "P2_MCU", status: "completed", depends_on: [], gate_mode: "after_completed" },
              ],
            },
          });
        }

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

      // 2a. SCH orchestrator MUST be 403-blocked from directly dispatching pcb_layout (must use handoff_to_pcb)
      const orchParent = await control.sessions.create({
        name: "[编排] SCH父会话",
        cwd,
        agentRole: "orchestrator",
      });
      liveSessionIds.push(orchParent.session.id);

      const deniedLayoutReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dispatch",
          role: "pcb_layout",
          module_id: "M1_BUCK",
          parent_session_id: orchParent.session.id,
          cwd,
        }),
      });
      const deniedLayoutRes = await postSubsession(deniedLayoutReq);
      expect(deniedLayoutRes.status).toBe(403);

      // 2b. Valid pcb_layout dispatch with pcb_floorplan parent + refs -> binds moduleId scope (no legacy gate/epoch), recalls RAG with stage="pcb"
      const pcbParent = await control.sessions.create({
        name: "[PCB整板规划] PCB测试父会话",
        cwd,
        agentRole: "pcb_floorplan",
      });
      liveSessionIds.push(pcbParent.session.id);

      const layoutReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dispatch",
          role: "pcb_layout",
          module_id: "M1_BUCK",
          refs: ["U1", "L1", "C1", "C2"],
          parent_session_id: pcbParent.session.id,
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
      expect(layoutJson.dispatch_epoch).toBeUndefined();
      expect(layoutJson.gate_phase).toBeUndefined();
      expect(layoutJson.refs).toEqual(["U1", "L1", "C1", "C2"]);
      const childId = String(layoutJson.session_id);
      liveSessionIds.push(childId);

      // Lean Block-First scope persisted in manager: moduleId only, no legacy dispatchEpoch
      expect(getSessionIdentityScope(childId)).toEqual({
        moduleId: "M1_BUCK",
        dispatchEpoch: null,
      });

      // Verify daemon calls: no legacy gate status call, dispatch-recall (normalized stage="pcb"), and identity/register with moduleId only
      expect(calls.some((c) => c.path === "/api/eda/pcb/gate/status")).toBe(false);
      expect(
        calls.some(
          (c) =>
            c.path === "/api/knowledge/dispatch-recall" &&
            c.body.stage === "pcb",
        ),
      ).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.path === "/api/agent/identity/register" &&
            c.body.sessionId === childId &&
            c.body.moduleId === "M1_BUCK" &&
            c.body.dispatchEpoch === undefined,
        ),
      ).toBe(true);

      // Verify the prompt actually delivered to the pcb_layout child contains Block-First instructions + RAG recall
      const layoutMsgs = await control.sessions.getMessages(childId);
      const layoutPromptText = JSON.stringify(layoutMsgs.messages);
      expect(layoutPromptText).toContain("eda_pcb_block_build");
      expect(layoutPromptText).toContain("M1_BUCK");
      expect(layoutPromptText).toContain("U1, L1, C1, C2");
      expect(layoutPromptText).toContain("Buck SW 节点面积最小化");

      // 2c. Verify PCB notify_parent triggers automatic parent wakeup with PCB role & gate metadata
      const notifyReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "notify_parent",
          session_id: childId,
          parent_session_id: pcbParent.session.id,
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
      expect(notifyEnv.data.parent_session_id).toBe(pcbParent.session.id);

      // 2d. Verify single-page audit auto-resolves task_ids from plan.yaml into dispatch brief
      fs.mkdirSync(path.join(cwd, ".eda-agent"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, ".eda-agent", "plan.yaml"),
        [
          "project: Demo",
          "tasks:",
          "  - id: T1-power",
          "    module: Power",
          "    page: P1_Power",
          "    status: done",
          "  - id: T2-ldo",
          "    module: LDO",
          "    page: P1_Power",
          "    status: done",
          "  - id: T3-mcu",
          "    module: MCU",
          "    page: P2_MCU",
          "    status: done",
        ].join("\n"),
        "utf8",
      );
      const pageAuditReq = new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dispatch",
          role: "audit",
          audit_scope: "page",
          target_page: "P1_Power",
          cwd,
        }),
      });
      const pageAuditRes = await postSubsession(pageAuditReq);
      expect(pageAuditRes.status).toBe(200);
      const pageAuditEnv = (await pageAuditRes.json()) as { ok: boolean; data: Record<string, unknown> };
      const pageAuditId = String(pageAuditEnv.data.session_id);
      liveSessionIds.push(pageAuditId);
      const pageAuditMsgs = await control.sessions.getMessages(pageAuditId);
      const pageAuditPromptText = JSON.stringify(pageAuditMsgs.messages);
      expect(pageAuditPromptText).toContain("T1-power");
      expect(pageAuditPromptText).toContain("T2-ldo");
      expect(pageAuditPromptText).not.toContain("T3-mcu");
      expect(pageAuditPromptText).toContain("关联任务 ID（submit_artifact 必填）");
      expect(pageAuditPromptText).toContain("P1_Power");

      // 3. S4 unified audit dispatch with project scope uses lean brief referencing S4 & pcb-brief.yaml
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
      expect(auditPromptText).toContain("全工程整体审计");
      expect(auditPromptText).toContain("S4");
      expect(auditPromptText).toContain("pcb-brief.yaml");
    } finally {
      server.stop(true);
    }
  }, 15_000);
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
    { role: "pcb_floorplan", promptFile: "pcb-floorplan.md" },
    { role: "pcb_layout", promptFile: "pcb-layout.md" },
    { role: "pcb_review", promptFile: "pcb-review.md" },
    { role: "pcb_silkscreen", promptFile: "pcb-silkscreen.md" },
  ];

  // Explicit negative prohibitions in prompts (tools referenced ONLY to forbid calling them)
  const PROHIBITED_PROMPT_TOOL_MENTIONS: Partial<Record<AgentRole, Record<string, RegExp>>> = {
    orchestrator: {
      eda_render_schematic: /不在主会话重复[^\n]*`eda_render_schematic`/,
      eda_sch_audit: /不在主会话重复[^\n]*`eda_sch_audit`/,
    },
  };

  // Tools referenced in a coordinator prompt ONLY to delegate execution/signoff to another role
  const DELEGATED_PROMPT_TOOL_MENTIONS: Partial<
    Record<AgentRole, Record<string, { ownerRole: AgentRole; linePattern: RegExp }>>
  > = {
    pcb_floorplan: {
      eda_pcb_dfm_check: {
        ownerRole: "pcb_review",
        linePattern: /pcb_review.*eda_pcb_dfm_check/,
      },
      eda_pcb_simulate: {
        ownerRole: "pcb_review",
        linePattern: /pcb_review.*eda_pcb_simulate/,
      },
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
      toolsByRole.set(role, new Set<string>(["read", "ls"]));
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

    // Delegated submodule tool registrations invoked unconditionally from index.ts (e.g. advisor/register.ts)
    if (src.includes("registerAdvisor(pi")) {
      const advisorRegPath = path.join(path.dirname(EDA_TOOLS_INDEX), "advisor", "register.ts");
      const advisorConstPath = path.join(path.dirname(EDA_TOOLS_INDEX), "advisor", "constants.ts");
      if (fs.existsSync(advisorRegPath) && fs.existsSync(advisorConstPath)) {
        const regSrc = fs.readFileSync(advisorRegPath, "utf8");
        const constSrc = fs.readFileSync(advisorConstPath, "utf8");
        const constMatch = constSrc.match(/ADVISOR_TOOL_NAME\s*=\s*["'`]([a-z0-9_]+)["'`]/);
        if (constMatch && regSrc.includes("pi.registerTool(")) {
          const advisorTool = constMatch[1];
          allTools.add(advisorTool);
          for (const { role } of SPECIALIZED_ROLE_PROMPTS) {
            toolsByRole.get(role)!.add(advisorTool);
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

    // Known YAML schema field names prefixed like tools (not callable tools)
    const knownSchemaFields = new Set<string>(["eda_device_uuid"]);

    const unknown = new Set<string>();
    const backtickToolMatches = promptText.matchAll(/`([a-z][a-z0-9_]+)(?:\([^`]*\))?`/g);
    for (const m of backtickToolMatches) {
      const id = m[1];
      if (
        /^(?:eda_|search_|record_|query_|fetch_|ocr_|instantiate_|update_plan|submit_artifact|ask_user|web_search|subsession)/.test(
          id,
        ) &&
        !knownTools.has(id) &&
        !knownSchemaFields.has(id)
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
    const knownTools = new Set<string>(["read", "ls", ...extensionTools]);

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
      const delegated = DELEGATED_PROMPT_TOOL_MENTIONS[role] ?? {};

      for (const tool of referencedTools) {
        expect(knownTools.has(tool)).toBe(true);

        if (tool in prohibited) {
          expect(promptText).toMatch(prohibited[tool]!);
          expect(allowlist.has(tool)).toBe(false);
          continue;
        }

        if (tool in delegated) {
          const spec = delegated[tool]!;
          const matchingLines = promptText.split(/\r?\n/).filter((l) => l.includes(tool));
          expect(matchingLines.length).toBeGreaterThan(0);
          for (const line of matchingLines) {
            expect(line).toMatch(spec.linePattern);
          }
          expect(allowlist.has(tool)).toBe(false);
          expect(extRoleTools.has(tool)).toBe(false);
          expect(extractToolsList(spec.ownerRole)).toContain(tool);
          expect(toolsByRole.get(spec.ownerRole)!.has(tool)).toBe(true);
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
    const knownTools = new Set<string>(["read", "ls", ...extensionTools]);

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
          /eda_pcb_handoff_scan|eda_schematic_summary|eda_netlist_query|eda_pcb_inspect_selection|eda_pcb_voxel_map|eda_pcb_preview_copper|mcp__pdf_reader__inspect/,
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

    expect(visionPromptCount).toBeGreaterThanOrEqual(1);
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
    expect(memoryPromptCount).toBeGreaterThanOrEqual(3);
  });

  test("bidirectional roles.ts ↔ eda-tools/index.ts registration, vision role guard, and lesson/tool description hygiene", () => {
    const { toolsByRole } = parseRegisteredExtensionTools();
    const allEnabledPiHome = createPiHomeWithFlags({ vision: true, ocr: true, memory: true });
    process.env.PI_CODING_AGENT_DIR = allEnabledPiHome;

    // 1. Every non-MCP tool listed in roles.ts --tools for a role must actually be registered in eda-tools/index.ts
    for (const { role } of SPECIALIZED_ROLE_PROMPTS) {
      const allowlist = extractToolsList(role).filter((t) => !t.startsWith("mcp__"));
      const registered = toolsByRole.get(role)!;
      for (const tool of allowlist) {
        expect(
          registered.has(tool),
          `[${role}] roles.ts --tools allows \`${tool}\`, but eda-tools/index.ts does not register it for "${role}"`,
        ).toBe(true);
      }
    }
    expect(toolsByRole.get("pcb_review")!.has("eda_pcb_voxel_map")).toBe(true);
    expect(toolsByRole.get("orchestrator")!.has("eda_sch_audit")).toBe(false);

    // 2. eda-tools/index.ts hygiene: role-gated vision toggle (inline or via WindowFreeze harness),
    //    no stale Stage 1-5 labels, no 10-grid unit bug or inverted GND ban
    const extSrc = fs.readFileSync(EDA_TOOLS_INDEX, "utf8");
    const hookIdx = extSrc.indexOf('pi.on("before_agent_start"');
    if (hookIdx > 0) {
      const hookSrc = extSrc.slice(hookIdx);
      expect(hookSrc).toMatch(/AGENT_ROLE === "selection"[\s\S]*eda_analyze_image/);
    } else {
      expect(extSrc).toContain("registerHarnessEfficiency(pi");
      const wfPath = path.join(path.dirname(EDA_TOOLS_INDEX), "harness", "windowFreeze.ts");
      expect(fs.existsSync(wfPath)).toBe(true);
      const wfSrc = fs.readFileSync(wfPath, "utf8");
      expect(wfSrc).toMatch(/VISION_ELIGIBLE_ROLES[\s\S]*"selection"[\s\S]*eda_analyze_image/);
    }
    expect(extSrc).not.toContain("引脚顺向出线>=10格");
    expect(extSrc).not.toContain("倒置 VCC/GND");
    expect(extSrc).not.toContain("纯文本模型可将返回的 local_path 传给 eda_analyze_image 解读");
    expect(extSrc).not.toMatch(/label:\s*"[^"]*Stage\s*[1-5][^"]*"/);

    // 3. All lessons/*.md have valid stages (no invalid "planning") and no leaked internal paper/code jargon
    const validStages = new Set([
      "orchestrator",
      "selection",
      "script",
      "validate",
      "audit",
      "pcb",
      "pcb_handoff",
      "pcb_floorplan",
      "pcb_layout",
      "pcb_review",
      "pcb_silkscreen",
    ]);
    const lessonsDir = path.join(AGENT_ASSETS_DIR, "lessons");
    const lessonFiles = fs.readdirSync(lessonsDir).filter((f) => f.endsWith(".md"));
    expect(lessonFiles.length).toBeGreaterThanOrEqual(60);
    for (const fn of lessonFiles) {
      const text = fs.readFileSync(path.join(lessonsDir, fn), "utf8");
      const stageMatch = text.match(/^stages:\s*\[([^\]]*)\]/m);
      expect(stageMatch, `${fn} missing stages frontmatter`).toBeTruthy();
      const stages = stageMatch![1]
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      expect(stages.length, `${fn} has empty stages`).toBeGreaterThan(0);
      for (const st of stages) {
        expect(validStages.has(st), `${fn} contains invalid stage "${st}"`).toBe(true);
      }
      expect(text, `${fn} leaked arXiv citation`).not.toContain("arXiv:");
      expect(text, `${fn} leaked internal function validateSchIntentV2`).not.toContain("validateSchIntentV2");
    }
  });
});

describe("SCH orchestrator Plan A single-script gate & compact status payload", () => {
  test("blocks concurrent second script dispatch while another script is working, allows parallel selection, and omits bloated ports from status", async () => {
    await freshDb();
    restoreFakePi = installFakePi({ FAKE_PI_SLOW_TURN_MS: "5000" });

    const cwd = await makeTempDir();
    tempDirs.push(cwd);

    const taskStatuses: Record<string, string> = {
      "T1-power": "selection_locked",
      "T2-mcu": "selection_locked",
      "T3-periph": "pending",
    };
    const hugePorts = Array.from({ length: 50 }, (_, idx) => `BP_SIG_${idx + 1} (inout: long description for port ${idx + 1})`);

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/workflow/plan") {
          return Response.json({
            ok: true,
            plan: {
              project: "SerialScriptTest",
              version: 1,
              tasks: [
                {
                  id: "T1-power",
                  title: "Power",
                  in_scope: ["LDO"],
                  out_of_scope: [],
                  depends_on: [],
                  gate_mode: "after_selection_locked",
                  status: taskStatuses["T1-power"],
                  target_page: "P1_Power",
                },
                {
                  id: "T2-mcu",
                  title: "MCU",
                  in_scope: ["MCU"],
                  out_of_scope: [],
                  depends_on: ["T1-power"],
                  gate_mode: "after_selection_locked",
                  status: taskStatuses["T2-mcu"],
                  target_page: "P2_MCU",
                },
                {
                  id: "T3-periph",
                  title: "Peripherals",
                  in_scope: ["LED"],
                  out_of_scope: [],
                  depends_on: ["T2-mcu"],
                  gate_mode: "after_selection_locked",
                  status: taskStatuses["T3-periph"],
                  target_page: "P3_Periph",
                },
              ],
            },
          });
        }
        if (url.pathname === "/api/workflow/module") {
          const tid = url.searchParams.get("task_id") || "T1-power";
          return Response.json({
            ok: true,
            exists: tid !== "T3-periph",
            circuit_yaml_path: `${cwd}/.eda-agent/modules/${tid}/circuit.yaml`,
            design_md_path: `${cwd}/.eda-agent/modules/${tid}/design.md`,
            stats: { components: 12, dnp_components: 0, nets: 55, ports: hugePorts.length },
            plan_changes: ["change-1", "change-2"],
            ports: hugePorts,
          });
        }
        if (url.pathname === "/api/workflow/task-status") {
          const b = (await req.json()) as { task_id?: string; status?: string };
          if (b.task_id && b.status) taskStatuses[b.task_id] = b.status;
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/eda/sch/ensure-page") {
          const b = (await req.json()) as { target_page?: string };
          return Response.json({
            ok: true,
            action: "created",
            page_name: b.target_page || "P1_Power",
            pageName: b.target_page || "P1_Power",
            page_uuid: `uuid-${b.target_page || "P1"}`,
            pageUuid: `uuid-${b.target_page || "P1"}`,
          });
        }
        if (url.pathname === "/api/knowledge/dispatch-recall") {
          return Response.json({ ok: true, injected: [] });
        }
        if (url.pathname === "/api/agent/identity/register" || url.pathname === "/api/agent/identity/revoke") {
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    process.env.EDA_DAEMON_URL = `http://127.0.0.1:${server.port}`;

    try {
      const parent = await control.sessions.create({
        name: "编排-SerialScriptTest",
        cwd,
        agentRole: "orchestrator",
      });
      liveSessionIds.push(parent.session.id);

      // 1. Dispatch first script (T1-power) -> succeeds and starts working
      const s1Res = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dispatch",
            role: "script",
            task_id: "T1-power",
            parent_session_id: parent.session.id,
            cwd,
          }),
        }),
      );
      expect(s1Res.status).toBe(200);
      const s1Body = (await s1Res.json()) as { ok: boolean; data: Record<string, unknown> };
      expect(s1Body.data.ok).toBe(true);
      liveSessionIds.push(String(s1Body.data.session_id));

      // 2. While T1-power script is working, dispatching a second script (T2-mcu) MUST be blocked with 409
      const s2Res = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dispatch",
            role: "script",
            task_id: "T2-mcu",
            parent_session_id: parent.session.id,
            cwd,
          }),
        }),
      );
      expect(s2Res.status).toBe(409);
      const s2Body = (await s2Res.json()) as { ok: boolean; data: { ok: boolean; error: string } };
      expect(s2Body.data.ok).toBe(false);
      expect(s2Body.data.error).toContain("单画布独占会话");
      expect(s2Body.data.error).toContain("T1-power");

      // 3. Meanwhile, dispatching a selection task (T3-periph) in parallel with the working script MUST succeed
      const selRes = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dispatch",
            role: "selection",
            task_id: "T3-periph",
            parent_session_id: parent.session.id,
            cwd,
          }),
        }),
      );
      expect(selRes.status).toBe(200);
      const selBody = (await selRes.json()) as { ok: boolean; data: Record<string, unknown> };
      expect(selBody.data.ok).toBe(true);
      liveSessionIds.push(String(selBody.data.session_id));

      // 4. action="status" returns compact payload with concurrency & target_page, and WITHOUT bloated ports array
      const stRes = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "status",
            parent_session_id: parent.session.id,
            cwd,
          }),
        }),
      );
      expect(stRes.status).toBe(200);
      const stRaw = await stRes.text();
      expect(stRaw).not.toContain("BP_SIG_1");
      const stJson = JSON.parse(stRaw) as {
        ok: boolean;
        data: {
          concurrency: { active_selection_task: string | null; active_script_tasks: string[]; working_count: number };
          plan_tasks: Array<{ id: string; target_page?: string }>;
          subsessions: Array<{ artifact?: Record<string, unknown> }>;
        };
      };
      expect(stJson.data.concurrency.active_selection_task).toBe("T3-periph");
      expect(stJson.data.concurrency.active_script_tasks).toEqual(["T1-power"]);
      expect(stJson.data.plan_tasks.find((t) => t.id === "T1-power")?.target_page).toBe("P1_Power");
      for (const s of stJson.data.subsessions) {
        if (s.artifact) {
          expect("ports" in s.artifact).toBe(false);
        }
      }

      // Let slow fake-pi turns settle cleanly before teardown
      await Bun.sleep(200);
    } finally {
      server.stop(true);
    }
  }, 20_000);

  test("blocks deprecated pcb_handoff dispatch with 409 (routing to audit before brief or pcb_floorplan after brief) and hides it from subsession tool schema", async () => {
    await freshDb();
    const cwd = await makeTempDir();
    tempDirs.push(cwd);

    // 1. Without .eda-agent/pcb-brief.yaml -> 409 recommends S4 audit
    const r1 = await postSubsession(
      new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dispatch", role: "pcb_handoff", cwd }),
      }),
    );
    expect(r1.status).toBe(409);
    const j1 = (await r1.json()) as { data: { ok: boolean; code?: string; recommended_role?: string; error?: string } };
    expect(j1.data.ok).toBe(false);
    expect(j1.data.code).toBe("deprecated_role_superseded");
    expect(j1.data.recommended_role).toBe("audit");

    // 2. With .eda-agent/pcb-brief.yaml already saved by S4 audit -> 409 recommends P1 pcb_floorplan
    fs.mkdirSync(path.join(cwd, ".eda-agent"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".eda-agent", "pcb-brief.yaml"), "schema_version: pcb-brief/v1\n", "utf8");
    const r2 = await postSubsession(
      new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dispatch", role: "pcb_handoff", cwd }),
      }),
    );
    expect(r2.status).toBe(409);
    const j2 = (await r2.json()) as { data: { ok: boolean; code?: string; recommended_role?: string; error?: string } };
    expect(j2.data.ok).toBe(false);
    expect(j2.data.code).toBe("deprecated_role_superseded");
    expect(j2.data.recommended_role).toBe("pcb_floorplan");
    expect(j2.data.error).toContain("pcb_floorplan");

    // 3. subsession tool role enum in eda-tools/index.ts no longer offers pcb_handoff
    const extSrc = fs.readFileSync(
      path.resolve(import.meta.dir, "..", "..", "agent-assets", "extensions", "eda-tools", "index.ts"),
      "utf8",
    );
    const subStart = extSrc.indexOf('name: "subsession"');
    const subEnd = extSrc.indexOf('name: "submit_artifact"', subStart);
    expect(subStart).toBeGreaterThan(0);
    expect(extSrc.slice(subStart, subEnd)).not.toContain('Type.Literal("pcb_handoff")');
  });

  test("handoff_to_pcb spawns peer root PCB Orchestrator (parentSessionId=null, designDomain=pcb), deduplicates, and enforces pcb_floorplan dispatch boundaries", async () => {
    await freshDb();
    const cwd = await makeTempDir();
    tempDirs.push(cwd);
    fs.mkdirSync(path.join(cwd, ".eda-agent"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".eda-agent", "pcb-brief.yaml"), "schema_version: pcb-brief/v1\nproject_name: APM32\n", "utf8");

    restoreFakePi = await installFakePi({ replyText: "PCB 编排已就位" });

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/agent/identity/register") {
          const body = (await req.json()) as Record<string, unknown>;
          return Response.json({
            ok: true,
            identityToken: `tok-${String(body.sessionId)}-${String(body.role)}`,
          });
        }
        return Response.json({ ok: true });
      },
    });
    process.env.EDA_DAEMON_URL = `http://127.0.0.1:${server.port}`;
    process.env.EDA_CONTROL_SECRET = "secret-v7-peer";

    try {
      const schParent = await control.sessions.create({
        cwd,
        name: "编排-APM32",
        agentRole: "orchestrator",
        designDomain: "sch",
      });
      liveSessionIds.push(schParent.session.id);

      // 1. handoff_to_pcb spawns a TOP-LEVEL root pcb_floorplan session in PCB domain
      const h1 = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "handoff_to_pcb",
            parent_session_id: schParent.session.id,
            cwd,
            prompt: "全工程终审已通过，请与用户商讨板框与宏观布局。",
          }),
        }),
      );
      expect(h1.status).toBe(200);
      const j1 = (await h1.json()) as { ok: boolean; data: Record<string, unknown> };
      expect(j1.data.ok).toBe(true);
      expect(j1.data.handed_off).toBe(true);
      expect(j1.data.reused_existing).toBe(false);
      expect(j1.data.design_domain).toBe("pcb");
      expect(j1.data.role).toBe("pcb_floorplan");
      const pcbRootId = String(j1.data.session_id);
      liveSessionIds.push(pcbRootId);

      // Verify DB row is genuinely a root session (parentSessionId === null) in PCB domain!
      const db = await getDb();
      const rows = db.select().from(sessionsTable).all();
      const pcbRow = rows.find((r) => r.id === pcbRootId);
      expect(pcbRow).toBeDefined();
      expect(pcbRow?.parentSessionId).toBeNull();
      expect(pcbRow?.designDomain).toBe("pcb");
      expect(pcbRow?.agentRole).toBe("pcb_floorplan");

      // 2. Duplicate handoff_to_pcb without rework=true reuses the existing root PCB Orchestrator
      const h2 = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "handoff_to_pcb",
            parent_session_id: schParent.session.id,
            cwd,
          }),
        }),
      );
      expect(h2.status).toBe(200);
      const j2 = (await h2.json()) as { ok: boolean; data: Record<string, unknown> };
      expect(j2.data.reused_existing).toBe(true);
      expect(j2.data.session_id).toBe(pcbRootId);

      // 3. Caller-role boundaries: pcb_floorplan CANNOT dispatch SCH selection/script or nested pcb_floorplan!
      for (const forbiddenRole of ["selection", "script", "pcb_floorplan"]) {
        const bad = await postSubsession(
          new Request("http://127.0.0.1:49630/api/eda/subsession", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "dispatch",
              role: forbiddenRole,
              task_id: `forbidden-${forbiddenRole}`,
              parent_session_id: pcbRootId,
              cwd,
            }),
          }),
        );
        expect(bad.status).toBe(403);
        const bj = (await bad.json()) as { data: { ok: boolean; code?: string } };
        expect(bj.data.ok).toBe(false);
        expect(bj.data.code).toBe("pcb_orchestrator_role_scope");
      }

      // 4. pcb_floorplan CAN dispatch pcb_review as its own child under PCB domain
      const rev = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dispatch",
            role: "pcb_review",
            task_id: "P4-review",
            parent_session_id: pcbRootId,
            cwd,
            prompt: "执行 P4 终审",
          }),
        }),
      );
      expect(rev.status).toBe(200);
      const rj = (await rev.json()) as { data: Record<string, unknown> };
      expect(rj.data.ok).toBe(true);
      const revId = String(rj.data.session_id);
      liveSessionIds.push(revId);
      const revRow = db.select().from(sessionsTable).all().find((r) => r.id === revId);
      expect(revRow?.parentSessionId).toBe(pcbRootId);
      expect(revRow?.designDomain).toBe("pcb");

      // 5. Red-Team P0/P1 regression: pcb_floorplan CANNOT call lock, CANNOT message non-child sessions,
      // CANNOT dispatch audit when pcb-brief.yaml exists, AND when pcb-brief.yaml is absent dispatching
      // audit spawns a REAL agentRole="audit" child (NOT silently corrupted into "pcb_layout"!).
      const lockAttempt = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "lock",
            task_id: "T1-power",
            parent_session_id: pcbRootId,
            cwd,
          }),
        }),
      );
      expect(lockAttempt.status).toBe(403);

      const crossMsg = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "message",
            session_id: schParent.session.id,
            parent_session_id: pcbRootId,
            prompt: "hijack sch parent",
          }),
        }),
      );
      expect(crossMsg.status).toBe(403);

      const auditWhenBriefExists = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dispatch",
            role: "audit",
            audit_scope: "project",
            parent_session_id: pcbRootId,
            cwd,
          }),
        }),
      );
      expect(auditWhenBriefExists.status).toBe(403);

      // Remove pcb-brief.yaml -> external hand-drawn schematic onboarding -> pcb_floorplan dispatches REAL audit child!
      fs.unlinkSync(path.join(cwd, ".eda-agent", "pcb-brief.yaml"));
      const auditFresh = await postSubsession(
        new Request("http://127.0.0.1:49630/api/eda/subsession", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "dispatch",
            role: "audit",
            audit_scope: "project",
            parent_session_id: pcbRootId,
            cwd,
          }),
        }),
      );
      expect(auditFresh.status).toBe(200);
      const aj = (await auditFresh.json()) as { data: Record<string, unknown> };
      const auditChildId = String(aj.data.session_id);
      liveSessionIds.push(auditChildId);
      const auditRow = db.select().from(sessionsTable).all().find((r) => r.id === auditChildId);
      expect(auditRow?.agentRole).toBe("audit");
      expect(auditRow?.parentSessionId).toBe(pcbRootId);
      expect(auditRow?.designDomain).toBe("pcb");

      await Bun.sleep(150);
    } finally {
      server.stop(true);
    }
  }, 20_000);

  test("request_sch_eco routes PCB ECO to SCH orchestrator with original script session lookup and completes via complete_sch_eco callback", async () => {
    await freshDb();
    restoreFakePi = installFakePi();
    const cwd = await makeTempDir();
    tempDirs.push(cwd);

    // Seed verified ECO proposal on disk
    const ecoId = "eco_test_rn678";
    const ecoDir = path.join(cwd, ".eda-agent", "eco", "pin-swap");
    fs.mkdirSync(ecoDir, { recursive: true });
    fs.writeFileSync(
      path.join(ecoDir, `${ecoId}.json`),
      JSON.stringify(
        {
          ecoId,
          status: "proposed",
          equivalenceProof: { verified: true, classesChecked: 1, edgeCountPreserved: 12 },
          totals: {
            eligibleGroups: 1,
            changedChannels: 8,
            changedPins: 16,
            crossingsBefore: 36,
            crossingsAfter: 0,
            crossingsEliminated: 36,
            hpwlSavedMm: 64.2,
          },
          groups: [{ refs: ["RN6", "RN7", "RN8"], channelCount: 12, changedChannels: 8 }],
          pinRemaps: [
            { ref: "RN7", pin: "1", oldNet: "DS1_E", newNet: "DS2_B", taskId: "T4-time-display" },
            { ref: "RN8", pin: "1", oldNet: "DS2_B", newNet: "DS1_E", taskId: "T4-time-display" },
          ],
          blueprintPatches: [
            {
              taskId: "T4-time-display",
              netsUpsert: { DS1_E: ["U55.9", "RN8.1"], DS2_B: ["U56.12", "RN7.1"] },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const schRoot = await control.sessions.create({
      name: "[SCH编排] radio-clock",
      cwd,
      parentSessionId: null,
      designDomain: "sch",
      agentRole: "orchestrator",
    });
    liveSessionIds.push(schRoot.session.id);

    const origScript = await control.sessions.create({
      name: "[脚本] T4-time-display: 显示模块",
      cwd,
      parentSessionId: schRoot.session.id,
      designDomain: "sch",
      agentRole: "script",
      targetPage: "P5_Time_Display",
    });
    liveSessionIds.push(origScript.session.id);

    const pcbRoot = await control.sessions.create({
      name: "[PCB编排] radio-clock",
      cwd,
      parentSessionId: null,
      designDomain: "pcb",
      agentRole: "pcb_floorplan",
    });
    liveSessionIds.push(pcbRoot.session.id);

    // 1. RBAC: pcb_floorplan cannot call complete_sch_eco; orchestrator cannot call request_sch_eco
    const badComplete = await postSubsession(
      new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "complete_sch_eco",
          eco_id: ecoId,
          parent_session_id: pcbRoot.session.id,
          cwd,
        }),
      }),
    );
    expect(badComplete.status).toBe(403);

    const badReq = await postSubsession(
      new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "request_sch_eco",
          eco_id: ecoId,
          parent_session_id: schRoot.session.id,
          cwd,
        }),
      }),
    );
    expect(badReq.status).toBe(403);

    // 2. PCB orchestrator submits request_sch_eco -> wakes SCH orchestrator with original script session ID!
    const reqRes = await postSubsession(
      new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "request_sch_eco",
          eco_id: ecoId,
          parent_session_id: pcbRoot.session.id,
          brief: "RN6..RN8 排阻换脚可消除 36 处交叉",
          cwd,
        }),
      }),
    );
    expect(reqRes.status).toBe(200);
    const reqJson = (await reqRes.json()) as { data: Record<string, unknown> };
    expect(reqJson.data.ok).toBe(true);
    expect(reqJson.data.sch_orchestrator_session_id).toBe(schRoot.session.id);
    expect(reqJson.data.reused_existing).toBe(true);
    const targets = reqJson.data.target_script_sessions as Array<Record<string, unknown>>;
    expect(targets.length).toBe(1);
    expect(targets[0].taskId).toBe("T4-time-display");
    expect(targets[0].sessionId).toBe(origScript.session.id);
    expect(targets[0].targetPage).toBe("P5_Time_Display");
    expect(targets[0].recommendedAction).toBe("message");

    // Verify durable ECO dispatch provenance persisted on disk
    const storedAfterReq = JSON.parse(
      fs.readFileSync(path.join(ecoDir, `${ecoId}.json`), "utf8"),
    ) as { status: string; ecoDispatch?: { originPcbSessionId?: string; schOrchestratorSessionId?: string } };
    expect(storedAfterReq.status).toBe("requested_sch_eco");
    expect(storedAfterReq.ecoDispatch?.originPcbSessionId).toBe(pcbRoot.session.id);
    expect(storedAfterReq.ecoDispatch?.schOrchestratorSessionId).toBe(schRoot.session.id);

    // 3. SCH orchestrator finishes blueprint + original script rework -> calls complete_sch_eco -> wakes PCB orchestrator!
    const doneRes = await postSubsession(
      new Request("http://127.0.0.1:49630/api/eda/subsession", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "complete_sch_eco",
          eco_id: ecoId,
          parent_session_id: schRoot.session.id,
          summary: "T4-time-display 蓝图已同步，原脚本会话已完成原理图改线并通过页级 DRC 验收。",
          cwd,
        }),
      }),
    );
    expect(doneRes.status).toBe(200);
    const doneJson = (await doneRes.json()) as { data: Record<string, unknown> };
    expect(doneJson.data.ok).toBe(true);
    expect(doneJson.data.pcb_orchestrator_session_id).toBe(pcbRoot.session.id);
    expect(doneJson.data.notified).toBe(true);

    const storedAfterDone = JSON.parse(
      fs.readFileSync(path.join(ecoDir, `${ecoId}.json`), "utf8"),
    ) as { status: string; ecoDispatch?: { completedAt?: string; schSummary?: string } };
    expect(storedAfterDone.status).toBe("sch_rework_done");
    expect(Boolean(storedAfterDone.ecoDispatch?.completedAt)).toBe(true);
    expect(storedAfterDone.ecoDispatch?.schSummary).toContain("原脚本会话已完成");

    await Bun.sleep(150);
  }, 20_000);
});
