import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { handleDispatch } from "@/lib/eda/subsession/handleDispatch";
import type { SubsessionRequestContext } from "@/lib/eda/subsession/types";

function startMockDaemon(planTasks: Array<Record<string, unknown>>, moduleMap: Record<string, Record<string, unknown>>) {
  return new Promise<{ server: http.Server; url: string }>((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (u.pathname === "/api/workflow/plan") {
        res.end(JSON.stringify({ ok: true, plan: { project: "555-test", tasks: planTasks } }));
        return;
      }
      if (u.pathname === "/api/workflow/module") {
        const tid = u.searchParams.get("task_id") || "";
        res.end(JSON.stringify(moduleMap[tid] ?? { ok: true, exists: false }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe("v30 SCH dispatch mutex prevents duplicate concurrent T1 script/selection subsessions", () => {
  test("1. Blocks second T1 script dispatch even with rework=true and task.status='completed' while T1 script #1 is still working", async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v30-t1-mutex-"));
    const prevDaemonUrl = process.env.EDA_DAEMON_URL;
    const mock = await startMockDaemon(
      [
        {
          id: "T1-power",
          title: "USB-C 供电与充电",
          status: "completed",
          target_page: "P1_Power_USB",
          in_scope: ["USB-C"],
          out_of_scope: [],
          depends_on: [],
          gate_mode: "after_selection_locked",
        },
        {
          id: "T2-led",
          title: "555 呼吸灯",
          status: "selection_locked",
          target_page: "P2_LED",
          in_scope: ["555"],
          out_of_scope: [],
          depends_on: [],
          gate_mode: "after_selection_locked",
        },
      ],
      {
        "T1-power": {
          ok: true,
          exists: true,
          circuit_yaml_path: path.join(tmpWs, ".eda-agent", "modules", "T1-power", "circuit.yaml"),
          needs_build_refs: [],
        },
        "T2-led": {
          ok: true,
          exists: true,
          circuit_yaml_path: path.join(tmpWs, ".eda-agent", "modules", "T2-led", "circuit.yaml"),
          needs_build_refs: [],
        },
      },
    );
    process.env.EDA_DAEMON_URL = mock.url;

    const db = await getDb();
    const nowMs = Date.now();
    const parentId = `orch-v30-${nowMs}`;
    const liveT1Id = `script-t1-live-${nowMs}`;

    db.insert(sessionsTable)
      .values({ id: parentId, name: "SCH 编排", cwd: tmpWs, agentRole: "orchestrator", createdAt: nowMs, updatedAt: nowMs })
      .run();
    db.insert(sessionsTable)
      .values({
        id: liveT1Id,
        name: "[脚本] T1-power: USB-C 供电与充电",
        cwd: tmpWs,
        parentSessionId: parentId,
        agentRole: "script",
        targetPage: "P1_Power_USB",
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run();

    const origList = control.processes.list;
    (control.processes as { list: typeof origList }).list = (async () => ({
      processes: [
        {
          sessionId: liveT1Id,
          kind: "session" as const,
          name: "[脚本] T1-power: USB-C 供电与充电",
          cwd: tmpWs,
          pid: 88888,
          busy: true,
          startedAt: nowMs,
          lastActivity: nowMs,
        },
      ],
      limits: { maxConcurrent: 8, active: 1 },
    })) as unknown as typeof origList;

    try {
      const unwrap = async <T extends Record<string, unknown>>(res: Response): Promise<T> => {
        const raw = (await res.json()) as { data?: T } & T;
        return (raw.data ?? raw) as T;
      };

      // Exact HuNao live bug: task.status === "completed", orchestrator dispatches T1-power with rework=true
      // while liveT1Id is STILL working -> MUST 409 block with canvas_worker_busy & active_session_id!
      const reqSameTaskRework: SubsessionRequestContext = {
        body: { action: "dispatch", role: "script", task_id: "T1-power", rework: true, target_page: "P1_Power_USB" },
        action: "dispatch",
        effectiveBrief: "SW1 最小返工",
        headerSessionId: parentId,
        isHumanUi: false,
        parentSessionId: parentId,
        cwd: tmpWs,
        callerRole: "orchestrator",
      };
      const res1 = await handleDispatch(reqSameTaskRework);
      expect(res1.status).toBe(409);
      const j1 = await unwrap<{ ok?: boolean; code?: string; active_session_id?: string; error?: string }>(res1);
      expect(j1.ok).toBe(false);
      expect(j1.code).toBe("canvas_worker_busy");
      expect(j1.active_session_id).toBe(liveT1Id);
      expect(j1.error).toContain("严禁并发启动第二个同任务脚本子会话");

      // Different task T2-led is also blocked while T1 script is working
      const reqOtherTask: SubsessionRequestContext = {
        ...reqSameTaskRework,
        body: { action: "dispatch", role: "script", task_id: "T2-led", target_page: "P2_LED" },
      };
      const res2 = await handleDispatch(reqOtherTask);
      expect(res2.status).toBe(409);
      const j2 = await unwrap<{ ok?: boolean; code?: string; active_session_id?: string }>(res2);
      expect(j2.ok).toBe(false);
      expect(j2.code).toBe("canvas_worker_busy");
      expect(j2.active_session_id).toBe(liveT1Id);
    } finally {
      (control.processes as { list: typeof origList }).list = origList;
      db.delete(sessionsTable).where(eq(sessionsTable.id, liveT1Id)).run();
      db.delete(sessionsTable).where(eq(sessionsTable.id, parentId)).run();
      mock.server.close();
      if (prevDaemonUrl === undefined) delete process.env.EDA_DAEMON_URL;
      else process.env.EDA_DAEMON_URL = prevDaemonUrl;
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test("2. Blocks duplicate selection dispatch with rework=true while existing selection session is still working", async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v30-sel-mutex-"));
    const prevDaemonUrl = process.env.EDA_DAEMON_URL;
    const mock = await startMockDaemon(
      [
        {
          id: "T1-power",
          title: "USB-C 供电与充电",
          status: "selecting",
          target_page: "P1_Power_USB",
          in_scope: ["USB-C"],
          out_of_scope: [],
          depends_on: [],
          gate_mode: "after_selection_locked",
        },
      ],
      {},
    );
    process.env.EDA_DAEMON_URL = mock.url;

    const db = await getDb();
    const nowMs = Date.now();
    const parentId = `orch-sel-v30-${nowMs}`;
    const liveSelId = `sel-t1-live-${nowMs}`;

    db.insert(sessionsTable)
      .values({ id: parentId, name: "SCH 编排", cwd: tmpWs, agentRole: "orchestrator", createdAt: nowMs, updatedAt: nowMs })
      .run();
    db.insert(sessionsTable)
      .values({
        id: liveSelId,
        name: "[选型] T1-power: USB-C 供电与充电",
        cwd: tmpWs,
        parentSessionId: parentId,
        agentRole: "selection",
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run();

    const origList = control.processes.list;
    (control.processes as { list: typeof origList }).list = (async () => ({
      processes: [
        {
          sessionId: liveSelId,
          kind: "session" as const,
          name: "[选型] T1-power: USB-C 供电与充电",
          cwd: tmpWs,
          pid: 77777,
          busy: true,
          startedAt: nowMs,
          lastActivity: nowMs,
        },
      ],
      limits: { maxConcurrent: 8, active: 1 },
    })) as unknown as typeof origList;

    try {
      const unwrap = async <T extends Record<string, unknown>>(res: Response): Promise<T> => {
        const raw = (await res.json()) as { data?: T } & T;
        return (raw.data ?? raw) as T;
      };

      const res = await handleDispatch({
        body: { action: "dispatch", role: "selection", task_id: "T1-power", rework: true },
        action: "dispatch",
        effectiveBrief: "重选 T1",
        headerSessionId: parentId,
        isHumanUi: false,
        parentSessionId: parentId,
        cwd: tmpWs,
        callerRole: "orchestrator",
      });
      expect(res.status).toBe(409);
      const j = await unwrap<{ ok?: boolean; code?: string; active_session_id?: string }>(res);
      expect(j.ok).toBe(false);
      expect(j.code).toBe("selection_worker_busy");
      expect(j.active_session_id).toBe(liveSelId);
    } finally {
      (control.processes as { list: typeof origList }).list = origList;
      db.delete(sessionsTable).where(eq(sessionsTable.id, liveSelId)).run();
      db.delete(sessionsTable).where(eq(sessionsTable.id, parentId)).run();
      mock.server.close();
      if (prevDaemonUrl === undefined) delete process.env.EDA_DAEMON_URL;
      else process.env.EDA_DAEMON_URL = prevDaemonUrl;
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});
