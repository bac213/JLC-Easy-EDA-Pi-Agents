import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPcbDispatchBrief,
  formatPcbReviewMessageEnvelope,
} from "@/lib/eda/subsession/dispatchBriefs";
import { buildParentWakeupPrompt } from "@/lib/eda/subsessionCallback";
import { handleDispatchPcb } from "@/lib/eda/subsession/handleDispatchPcbAudit";
import { handleStatus, resetStatusPollGuard } from "@/lib/eda/subsession/handleLifecycle";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { buildRoleSpawnConfig } from "@/lib/pi/roles";
import { eq } from "drizzle-orm";
import type { SubsessionRequestContext } from "@/lib/eda/subsession/types";

describe("v29 Pinion PCB Floorplan <-> Review Contract, Gates 1/4/6 & Lossless Callbacks", () => {
  test("1. Stage-specific dispatch briefs and message envelopes align cleanly with review_stage", () => {
    const land = buildPcbDispatchBrief("pcb_review", {
      reviewStage: "land_placement",
      stagedId: "stg_abc",
      authorizeApply: true,
    });
    expect(land).toContain("review_stage");
    expect(land).toContain("land_placement");
    expect(land).toContain("stg_abc");
    expect(land).toContain("authorize_apply=true");
    expect(land).toContain("eda_pcb_review_submit");

    const elec = buildPcbDispatchBrief("pcb_review", {
      reviewStage: "electrical_signoff",
      fixNotes: ["R17 间距已修至 0.16mm", "GND 孤岛过孔已补齐"],
    });
    expect(elec).toContain("electrical_signoff");
    expect(elec).toContain("无需再调 `review_staged`");
    expect(elec).toContain("waivers[]");
    expect(elec).toContain("R17 间距已修至 0.16mm");

    const exp = buildPcbDispatchBrief("pcb_review", {
      reviewStage: "final_export",
      exportKinds: ["gerber", "bom", "pick_place"],
    });
    expect(exp).toContain("final_export");
    expect(exp).toContain("gerber, bom, pick_place");

    const env = formatPcbReviewMessageEnvelope("第 5 轮复验请查收", {
      reviewStage: "electrical_signoff",
      fixNotes: ["已修 DFM-001"],
    });
    expect(env).toContain("review_stage=electrical_signoff");
    expect(env).toContain("已修 DFM-001");
    expect(env).toContain("eda_pcb_review_submit");

    // Real local date injection in both silkscreen dispatch brief and role spawn system prompt
    const now = new Date();
    const expectedYmd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const expectedYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const silkBrief = buildPcbDispatchBrief("pcb_silkscreen", {});
    expect(silkBrief).toContain(expectedYmd);
    expect(silkBrief).toContain(expectedYm);
    expect(silkBrief).toContain('date_text="auto"');

    const tmpDateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v29-date-"));
    try {
      const spawnCfg = buildRoleSpawnConfig("pcb_silkscreen", tmpDateDir, "sess-date");
      const appendIdx = spawnCfg.extraCliArgs.indexOf("--append-system-prompt");
      expect(appendIdx).toBeGreaterThanOrEqual(0);
      const appended = spawnCfg.extraCliArgs[appendIdx + 1] ?? "";
      expect(appended).toContain(expectedYmd);
      expect(appended).toContain(expectedYm);
    } finally {
      fs.rmSync(tmpDateDir, { recursive: true, force: true });
    }
  });

  test("2. Lossless structured callbacks never truncate defect coordinates/IDs and never misroute stage instructions", () => {
    // 2a. land_placement + landed -> must route to live routing, NEVER silkscreen
    const landedPrompt = buildParentWakeupPrompt({
      childSessionId: "rev-1",
      parentSessionId: "fp-1",
      parentRole: "pcb_floorplan",
      taskId: "stg-001",
      role: "pcb_review",
      gateAction: "review_submitted",
      reviewStage: "land_placement",
      verdict: "landed",
      round: 1,
      copperRevision: 1,
      summary: "摆件暂存单 stg-001 已落盘",
    });
    expect(landedPrompt).toContain("立即进入阶段三实板跨块布线");
    expect(landedPrompt).toContain("切勿提前派发 `pcb_silkscreen`");

    // 2b. electrical_signoff + needs_fix (live_micro) -> carries full defect coordinates/IDs and FORBIDS eda_pcb_block_pack
    const liveFixPrompt = buildParentWakeupPrompt({
      childSessionId: "rev-1",
      parentSessionId: "fp-1",
      parentRole: "pcb_floorplan",
      taskId: "pcb-electrical_signoff",
      role: "pcb_review",
      gateAction: "review_submitted",
      reviewStage: "electrical_signoff",
      verdict: "needs_fix",
      recommendedScope: "live_micro",
      round: 4,
      copperRevision: 5,
      reportMdPath: "/ws/.eda-agent/pcb-review-report.md",
      contractJsonPath: "/ws/.eda-agent/pcb-review-contract.json",
      gateSnapshot: {
        ratlines: "PASS (0 未通飞线)",
        detailed_drc: "PASS (0 错 / 0 警)",
        dfm_electrical: "FAIL (2 blocker / 1 warn)",
        simulate: "PASS (0 blocker / 2 warn)",
      },
      openBlockers: [
        {
          id: "DFM-001",
          source: "dfm",
          rule_code: "jlc_pcb_pad_to_line_spacing",
          ref: "R17",
          net: "VDD_SYS",
          x_mm: 15.263,
          y_mm: -24.284,
          primitive_id: "da23036c80a74c4ee12",
          actual: "0.083mm",
          standard: "≥0.10mm",
          scope: "live_micro",
          message: "R17.2($2N24)↔VDD_SYS 间距不足",
        },
      ],
      summary: "第 4 轮仍剩 1 条实板线距阻断",
    });
    expect(liveFixPrompt).toContain("da23036c80a74c4ee12");
    expect(liveFixPrompt).toContain("15.263,-24.284");
    expect(liveFixPrompt).toContain("/ws/.eda-agent/pcb-review-report.md");
    expect(liveFixPrompt).toContain("严禁退回 `eda_pcb_block_pack` 重拼");

    // 2c. electrical_signoff + pass -> unlocks silkscreen & final_export and reports waivers
    const passPrompt = buildParentWakeupPrompt({
      childSessionId: "rev-1",
      parentSessionId: "fp-1",
      parentRole: "pcb_floorplan",
      taskId: "pcb-electrical_signoff",
      role: "pcb_review",
      gateAction: "review_submitted",
      reviewStage: "electrical_signoff",
      verdict: "pass",
      round: 5,
      copperRevision: 6,
      waivedCount: 2,
      summary: "四重电气终审全部通过",
    });
    expect(passPrompt).toContain("已解锁 `pcb_silkscreen` 与 `final_export`");
    expect(passPrompt).toContain("已登记豁免=2 条");

    // 2d. incomplete_no_submit -> warns explicitly
    const incompletePrompt = buildParentWakeupPrompt({
      childSessionId: "rev-1",
      parentSessionId: "fp-1",
      parentRole: "pcb_floorplan",
      taskId: "pcb-review",
      role: "pcb_review",
      gateAction: "review_feedback",
      verdict: "incomplete_no_submit",
      summary: "未调用交卷工具",
    });
    expect(incompletePrompt).toContain("尚未调用 `eda_pcb_review_submit` 正式交卷");
  });

  test("3. Gate 1 (land_placement staged_id validation) & Gate 4 (pcb_silkscreen electrical signoff prerequisite)", async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v29-gates-"));
    const prevDaemonUrl = process.env.EDA_DAEMON_URL;
    // Point daemon URL to an unreachable local port so daemonClient exercises deterministic offline contract read cleanly
    process.env.EDA_DAEMON_URL = "http://127.0.0.1:1";
    try {
      const mkReq = (body: SubsessionRequestContext["body"]): SubsessionRequestContext => ({
        body,
        action: "dispatch",
        effectiveBrief: body.brief,
        headerSessionId: "fp-parent-gate",
        isHumanUi: false,
        parentSessionId: "fp-parent-gate",
        cwd: tmpWs,
        callerRole: "pcb_floorplan",
      });

      const unwrap = async <T extends Record<string, unknown>>(res: Response): Promise<T> => {
        const raw = (await res.json()) as { data?: T } & T;
        return (raw.data ?? raw) as T;
      };

      // Gate 1: land_placement without staged_id -> 400
      const noStaged = await handleDispatchPcb(
        mkReq({ action: "dispatch", role: "pcb_review", review_stage: "land_placement" }),
        "pcb_review",
        "",
      );
      expect(noStaged.status).toBe(400);
      const noStagedJson = await unwrap<{ code?: string }>(noStaged);
      expect(noStagedJson.code).toBe("land_placement_requires_staged_id");

      // Gate 1: land_placement with already-applied staged_id -> 409
      fs.mkdirSync(path.join(tmpWs, ".eda-agent", "pcb-staged"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpWs, ".eda-agent", "pcb-staged", "stg_done.json"),
        JSON.stringify({ status: "applied" }),
        "utf8",
      );
      const appliedStaged = await handleDispatchPcb(
        mkReq({ action: "dispatch", role: "pcb_review", review_stage: "land_placement", staged_id: "stg_done" }),
        "pcb_review",
        "",
      );
      expect(appliedStaged.status).toBe(409);
      const appliedJson = await unwrap<{ code?: string }>(appliedStaged);
      expect(appliedJson.code).toBe("staged_patch_already_applied");

      // Gate 4: pcb_silkscreen without electrical_signoff contract -> 409
      const silkNoSign = await handleDispatchPcb(
        mkReq({ action: "dispatch", role: "pcb_silkscreen" }),
        "pcb_silkscreen",
        "",
      );
      expect(silkNoSign.status).toBe(409);
      const silkNoSignJson = await unwrap<{ code?: string }>(silkNoSign);
      expect(silkNoSignJson.code).toBe("silkscreen_requires_electrical_signoff");

      // Gate 4: stale electrical signoff (signed rev 1 != current copper_revision 2) -> 409
      fs.writeFileSync(
        path.join(tmpWs, ".eda-agent", "pcb-review-contract.json"),
        JSON.stringify({
          version: 1,
          copper_revision: 2,
          silk_revision: 0,
          electrical_signoff: { passed: true, copper_revision: 1, silk_revision_at_signoff: 0 },
        }),
        "utf8",
      );
      const silkStale = await handleDispatchPcb(
        mkReq({ action: "dispatch", role: "pcb_silkscreen" }),
        "pcb_silkscreen",
        "",
      );
      expect(silkStale.status).toBe(409);
    } finally {
      if (prevDaemonUrl === undefined) delete process.env.EDA_DAEMON_URL;
      else process.env.EDA_DAEMON_URL = prevDaemonUrl;
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test("4. Gate 6 anti-polling throttles consecutive subsession(status) polls on working child & hides SCH plan_tasks for pcb_floorplan", async () => {
    resetStatusPollGuard();
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v29-poll-"));
    const prevDaemonUrl = process.env.EDA_DAEMON_URL;
    process.env.EDA_DAEMON_URL = "http://127.0.0.1:1";
    const db = await getDb();
    const parentId = `fp-poll-${Date.now()}`;
    const childId = `rev-poll-${Date.now()}`;
    const nowMs = Date.now();

    db.insert(sessionsTable)
      .values({ id: parentId, name: "PCB 编排", cwd: tmpWs, agentRole: "pcb_floorplan", createdAt: nowMs, updatedAt: nowMs })
      .run();
    db.insert(sessionsTable)
      .values({
        id: childId,
        name: "[PCB终审] 电气四重终审",
        cwd: tmpWs,
        parentSessionId: parentId,
        agentRole: "pcb_review",
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run();

    const origList = control.processes.list;
    const origGetMessages = control.sessions.getMessages;
    let fakeWorking = true;
    (control.processes as { list: typeof origList }).list = (async () => ({
      processes: fakeWorking
        ? [
            {
              sessionId: childId,
              kind: "session" as const,
              name: "[PCB终审] 电气四重终审",
              cwd: tmpWs,
              pid: 99999,
              busy: true,
              startedAt: nowMs,
              lastActivity: nowMs,
            },
          ]
        : [],
      limits: { maxConcurrent: 8, active: fakeWorking ? 1 : 0 },
    })) as unknown as typeof origList;
    (control.sessions as { getMessages: typeof origGetMessages }).getMessages = (async () => ({
      messages: [],
      live: false,
    })) as unknown as typeof origGetMessages;

    try {
      const unwrap = async <T extends Record<string, unknown>>(res: Response): Promise<T> => {
        const raw = (await res.json()) as { data?: T } & T;
        return (raw.data ?? raw) as T;
      };

      const reqCtx: SubsessionRequestContext = {
        body: { action: "status" },
        action: "status",
        effectiveBrief: undefined,
        headerSessionId: parentId,
        isHumanUi: false,
        parentSessionId: parentId,
        cwd: tmpWs,
        callerRole: "pcb_floorplan",
      };

      // 1st poll succeeds and omits SCH plan_tasks for pcb_floorplan
      const r1 = await handleStatus(reqCtx);
      expect(r1.status).toBe(200);
      const j1 = await unwrap<Record<string, unknown>>(r1);
      expect(j1.ok).toBe(true);
      expect(j1.plan_tasks).toBeUndefined();

      // 2nd immediate poll while child is still working -> 429 poll_throttled!
      const r2 = await handleStatus(reqCtx);
      expect(r2.status).toBe(429);
      const j2 = await unwrap<{ ok?: boolean; code?: string }>(r2);
      expect(j2.ok).toBe(false);
      expect(j2.code).toBe("poll_throttled");

      // Once child finishes (idle), poll succeeds cleanly again!
      fakeWorking = false;
      const r3 = await handleStatus(reqCtx);
      expect(r3.status).toBe(200);
      const j3 = await unwrap<{ ok?: boolean }>(r3);
      expect(j3.ok).toBe(true);
    } finally {
      (control.processes as { list: typeof origList }).list = origList;
      (control.sessions as { getMessages: typeof origGetMessages }).getMessages = origGetMessages;
      db.delete(sessionsTable).where(eq(sessionsTable.id, childId)).run();
      db.delete(sessionsTable).where(eq(sessionsTable.id, parentId)).run();
      resetStatusPollGuard();
      if (prevDaemonUrl === undefined) delete process.env.EDA_DAEMON_URL;
      else process.env.EDA_DAEMON_URL = prevDaemonUrl;
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});
