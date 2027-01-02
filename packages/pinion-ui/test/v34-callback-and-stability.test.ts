import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { Emitter } from "@/lib/emitter";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import {
  scheduleParentWakeup,
  type ArtifactCallbackPayload,
  type LatestReviewContractSnapshot,
} from "@/lib/eda/subsessionCallback";
import type { PiEvent } from "@/lib/pi/types";

// Resolve workspace-sibling `agent-assets/extensions/eda-tools` runtime dependencies
// (`@earendil-works/pi-coding-agent`, `typebox`) to the real installed packages when
// running from `packages/pinion-ui`, while keeping dynamic imports out of pinion-ui's tsc graph.
const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const EDA_TOOLS_DIR = path.join(REPO_ROOT, "packages", "agent-assets", "extensions", "eda-tools");
const REAL_PI_CODING_AGENT_ENTRY = [
  path.join(
    REPO_ROOT,
    "packages",
    "agent-daemon",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "index.js",
  ),
  path.join(
    REPO_ROOT,
    "packages",
    "pinion-ui",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "index.js",
  ),
].find((p) => fs.existsSync(p));
const REAL_TYPEBOX_ENTRY = [
  path.join(REPO_ROOT, "packages", "pinion-ui", "node_modules", "typebox", "build", "index.mjs"),
  path.join(REPO_ROOT, "node_modules", ".bun", "node_modules", "typebox", "build", "index.mjs"),
].find((p) => fs.existsSync(p));

let depsRegistered = false;
async function ensureEdaToolsDepsRegistered(): Promise<void> {
  if (depsRegistered) return;
  depsRegistered = true;
  if (REAL_PI_CODING_AGENT_ENTRY) {
    const piMod = (await import(pathToFileURL(REAL_PI_CODING_AGENT_ENTRY).href)) as Record<
      string,
      unknown
    >;
    mock.module("@earendil-works/pi-coding-agent", () => piMod);
  }
  if (REAL_TYPEBOX_ENTRY) {
    const tbMod = (await import(pathToFileURL(REAL_TYPEBOX_ENTRY).href)) as Record<string, unknown>;
    mock.module("typebox", () => tbMod);
  }
}

beforeAll(async () => {
  await ensureEdaToolsDepsRegistered();
});

async function importEdaToolsModule<T>(relPath: string): Promise<T> {
  await ensureEdaToolsDepsRegistered();
  const fullPath = path.join(EDA_TOOLS_DIR, relPath);
  return (await import(pathToFileURL(fullPath).href)) as T;
}

interface RuntimeModule {
  createOwnedPagesState(env: Record<string, unknown>): unknown;
  createToolRuntime(
    env: Record<string, unknown>,
    ownedPages: unknown,
    script: unknown,
  ): {
    pcbTurn: { parentNotified: boolean };
    notifyPcbParent(
      cwd: string,
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<boolean>;
  };
}

interface AdvisorEngineModule {
  isTransientAdvisorNetworkError(error: unknown): boolean;
  runAdvisorConsultation(input: Record<string, unknown>): Promise<{
    settlement: { outcome: string; text: string };
    details: { outcome: string; triggerReason: string };
  }>;
}

interface AdvisorRegisterModule {
  ADVISOR_PLATEAU_STOP_LOSS_REASON: string;
  EdaStallDetector: new () => {
    observeToolResult(ev: {
      toolName: string;
      input?: Record<string, unknown>;
      content?: unknown;
      isError?: boolean;
    }): void;
    getPendingStallReason(): string | undefined;
    clearPendingTrigger(): void;
    reset(): void;
  };
  registerAdvisor(pi: unknown, opts: Record<string, unknown>): unknown;
}

interface EarlyCompactModule {
  REPEATED_READ_POLL_THRESHOLD: number;
  EarlyCompactController: new (opts: { role: string }) => {
    observeReadToolResult(
      toolName: string,
      input: Record<string, unknown> | undefined,
      content: unknown,
    ): string | undefined;
    observeToolResult(
      toolName: string,
      content: unknown,
      isError: boolean,
      input?: Record<string, unknown>,
    ): string | undefined;
    resetSession(): void;
  };
}

interface HarnessRegisterModule {
  registerHarnessEfficiency(pi: unknown, opts: Record<string, unknown>): unknown;
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function waitTicks(ms = 25): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function makeToolEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    daemonUrl: "http://127.0.0.1:49620",
    pinionUrl: "http://127.0.0.1:49630",
    agentRole: "pcb_review",
    currentSessionId: "sess-pcb-rev-1",
    identityToken: "tok-test",
    boundTargetPage: "",
    boundTargetPageUuid: "",
    boundModuleId: "",
    boundReworkRefs: [],
    legacyPcbGates: false,
    boundDispatchEpoch: undefined,
    extensionDir: process.cwd(),
    ...overrides,
  };
}

function makeAdvisorModel() {
  return {
    id: "claude-opus-4-6",
    api: "anthropic-messages",
    provider: "anthropic",
    input: ["text", "image"],
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
}

function makeAssistantReply(text: string, opts: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-6",
    usage: { input: 500, output: 60, cacheRead: 200, cacheWrite: 0, totalTokens: 760 },
    stopReason: "stop",
    timestamp: Date.now(),
    ...opts,
  };
}

describe("v34 A2: runtime.ts notifyPcbParent unwraps Pinion ok() .data envelope", () => {
  test("sets pcbTurn.parentNotified = true when Pinion wraps response as { ok: true, data: { ok: true, notified: true } }", async () => {
    const runtimeMod = await importEdaToolsModule<RuntimeModule>("handlers/runtime.ts");
    const fetchBodies: unknown[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) fetchBodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            ok: true,
            action: "notify_parent",
            notified: true,
            role: "pcb_review",
            parent_session_id: "fp-parent-1",
            delivery: "on_child_settle",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const env = makeToolEnv({ agentRole: "pcb_review" });
    const rt = runtimeMod.createToolRuntime(env, runtimeMod.createOwnedPagesState(env), undefined);
    expect(rt.pcbTurn.parentNotified).toBe(false);

    const notified = await rt.notifyPcbParent("/tmp/ws", {
      task_id: "pcb-electrical_signoff",
      gate_action: "review_submitted",
      review_stage: "electrical_signoff",
      verdict: "pass",
      round: 5,
      summary: "电气四重闸门全部通过",
    });

    expect(notified).toBe(true);
    expect(rt.pcbTurn.parentNotified).toBe(true);
    expect(fetchBodies.length).toBe(1);
  });

  test("handles flat { ok: true, notified: true } and respects { ok: true, data: { notified: false } }", async () => {
    const runtimeMod = await importEdaToolsModule<RuntimeModule>("handlers/runtime.ts");

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, notified: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const envFlat = makeToolEnv({ agentRole: "pcb_layout" });
    const rtFlat = runtimeMod.createToolRuntime(
      envFlat,
      runtimeMod.createOwnedPagesState(envFlat),
      undefined,
    );
    expect(
      await rtFlat.notifyPcbParent("/tmp/ws", {
        task_id: "M1",
        gate_action: "block_ready",
        summary: "M1 ready",
      }),
    ).toBe(true);
    expect(rtFlat.pcbTurn.parentNotified).toBe(true);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: { ok: true, action: "notify_parent", notified: false, reason: "session_closed" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const envFalse = makeToolEnv({ agentRole: "pcb_review" });
    const rtFalse = runtimeMod.createToolRuntime(
      envFalse,
      runtimeMod.createOwnedPagesState(envFalse),
      undefined,
    );
    expect(
      await rtFalse.notifyPcbParent("/tmp/ws", {
        task_id: "pcb-review",
        gate_action: "review_submitted",
        summary: "closed session",
      }),
    ).toBe(false);
    expect(rtFalse.pcbTurn.parentNotified).toBe(false);
  });
});

describe("v34 A2: subsessionCallback.ts stale-callback drop & fake incomplete_no_submit upgrade", () => {
  test("drops stale pcb_review callbacks whose round < latestRound in contract", async () => {
    const bus = new Emitter();
    const calls: Array<{ parentId: string; message: string }> = [];

    const contract: LatestReviewContractSnapshot = {
      copper_revision: 12,
      latest_submission: {
        round: 11,
        review_stage: "electrical_signoff",
        verdict: "needs_fix",
        summary: "Round 11 latest",
        submitted_at: new Date().toISOString(),
      },
      rounds: Array.from({ length: 11 }, (_, i) => ({ round: i + 1 })),
    };

    const stalePayload: ArtifactCallbackPayload = {
      childSessionId: "child-rev-stale",
      parentSessionId: "fp-parent-stale",
      parentRole: "pcb_floorplan",
      taskId: "pcb-electrical_signoff",
      role: "pcb_review",
      gateAction: "review_submitted",
      reviewStage: "electrical_signoff",
      verdict: "needs_fix",
      round: 4,
      summary: "2 hours old round 4 replay",
    };

    scheduleParentWakeup(stalePayload, {
      isChildLive: () => true,
      subscribeChild: (_id, fn) => bus.on("ev", fn),
      getChildLastReply: async () => "old round 4 reply",
      readLatestReviewContract: async () => contract,
      promptParent: async (parentId, message) => {
        calls.push({ parentId, message });
      },
      fallbackDelayMs: 5000,
      settleDebounceMs: 5,
    });

    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks(30);
    expect(calls.length).toBe(0);

    // Latest round (round === 11) is delivered normally
    scheduleParentWakeup(
      {
        ...stalePayload,
        childSessionId: "child-rev-fresh",
        round: 11,
        summary: "Round 11 current submission",
      },
      {
        isChildLive: () => true,
        subscribeChild: (_id, fn) => bus.on("ev", fn),
        getChildLastReply: async () => "round 11 reply",
        readLatestReviewContract: async () => contract,
        promptParent: async (parentId, message) => {
          calls.push({ parentId, message });
        },
        fallbackDelayMs: 5000,
        settleDebounceMs: 5,
      },
    );

    bus.emit("ev", { type: "agent_settled" } satisfies PiEvent);
    await waitTicks(30);
    expect(calls.length).toBe(1);
    expect(calls[0]!.message).toContain("Round 11 current submission");
  });

  test("upgrades fake incomplete_no_submit to actual review_submitted when contract has fresh submission within 120s", async () => {
    const fixedNow = 1_750_000_000_000;
    const calls: Array<{ parentId: string; message: string }> = [];

    const freshContract: LatestReviewContractSnapshot = {
      copper_revision: 169,
      silk_revision: 0,
      contractJsonPath: "/ws/.eda-agent/pcb-review-contract.json",
      reportMdPath: "/ws/.eda-agent/pcb-review-report.md",
      latest_submission: {
        round: 8,
        review_stage: "electrical_signoff",
        verdict: "pass",
        recommended_scope: "none",
        copper_revision: 169,
        silk_revision: 0,
        summary: "四重电气终审全部通过，已解锁丝印与导出",
        gate_snapshot: {
          ratlines: "PASS (0 未通飞线)",
          detailed_drc: "PASS (0 错 / 0 警)",
          dfm_electrical: "PASS",
          simulate: "PASS",
        },
        waived_items: [{ finding_id: "W1" }],
        submitted_at: new Date(fixedNow - 15_000).toISOString(),
      },
    };

    scheduleParentWakeup(
      {
        childSessionId: "child-rev-upgrade",
        parentSessionId: "fp-parent-upgrade",
        parentRole: "pcb_floorplan",
        taskId: "pcb-review",
        role: "pcb_review",
        gateAction: "review_feedback",
        verdict: "incomplete_no_submit",
        summary: "pcb_review 本轮已结束但未调用 eda_pcb_review_submit 正式交卷",
      },
      {
        isChildLive: () => false,
        nowMs: () => fixedNow,
        getChildLastReply: async () => "已完成正式交卷",
        readLatestReviewContract: async () => freshContract,
        promptParent: async (parentId, message) => {
          calls.push({ parentId, message });
        },
      },
    );

    await waitTicks(30);
    expect(calls.length).toBe(1);
    const msg = calls[0]!.message;
    expect(msg).toContain("action=review_submitted · verdict=pass");
    expect(msg).toContain("review_stage=`electrical_signoff`");
    expect(msg).toContain("第 8 轮");
    expect(msg).toContain("copper_revision=169");
    expect(msg).toContain("四重电气终审全部通过，已解锁丝印与导出");
    expect(msg).toContain("已解锁 `pcb_silkscreen` 与 `final_export`");
    expect(msg).not.toContain("尚未调用 `eda_pcb_review_submit` 正式交卷");

    // Stale submission older than 120s must NOT upgrade a genuine incomplete_no_submit
    const staleCalls: Array<{ parentId: string; message: string }> = [];
    scheduleParentWakeup(
      {
        childSessionId: "child-rev-genuinely-incomplete",
        parentSessionId: "fp-parent-upgrade",
        parentRole: "pcb_floorplan",
        taskId: "pcb-review",
        role: "pcb_review",
        gateAction: "review_feedback",
        verdict: "incomplete_no_submit",
        summary: "本轮确实未交卷",
      },
      {
        isChildLive: () => false,
        nowMs: () => fixedNow,
        getChildLastReply: async () => null,
        readLatestReviewContract: async () => ({
          ...freshContract,
          latest_submission: {
            ...freshContract.latest_submission!,
            submitted_at: new Date(fixedNow - 180_000).toISOString(),
          },
        }),
        promptParent: async (parentId, message) => {
          staleCalls.push({ parentId, message });
        },
      },
    );

    await waitTicks(30);
    expect(staleCalls.length).toBe(1);
    expect(staleCalls[0]!.message).toContain("尚未调用 `eda_pcb_review_submit` 正式交卷");
  });

  test("default contract reader loads .eda-agent/pcb-review-contract.json via child session DB cwd", async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v34-contract-"));
    const db = await getDb();
    const now = Date.now();
    const parentId = `fp-v34-${now}`;
    const childId = `rev-v34-${now}`;

    fs.mkdirSync(path.join(tmpWs, ".eda-agent"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, ".eda-agent", "pcb-review-contract.json"),
      JSON.stringify({
        version: 1,
        copper_revision: 9,
        silk_revision: 0,
        latest_submission: {
          round: 3,
          review_stage: "land_placement",
          verdict: "landed",
          recommended_scope: "none",
          copper_revision: 9,
          silk_revision: 0,
          summary: "摆件暂存单已审单落盘",
          submitted_at: new Date(now - 5_000).toISOString(),
        },
        rounds: [{ round: 1 }, { round: 2 }, { round: 3 }],
      }),
      "utf8",
    );

    db.insert(sessionsTable)
      .values({
        id: parentId,
        name: "PCB 编排",
        cwd: tmpWs,
        agentRole: "pcb_floorplan",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(sessionsTable)
      .values({
        id: childId,
        name: "PCB 终审",
        cwd: tmpWs,
        parentSessionId: parentId,
        agentRole: "pcb_review",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    try {
      const woken: string[] = [];
      scheduleParentWakeup(
        {
          childSessionId: childId,
          parentSessionId: parentId,
          parentRole: "pcb_floorplan",
          taskId: "pcb-review",
          role: "pcb_review",
          gateAction: "review_feedback",
          verdict: "incomplete_no_submit",
          summary: "fallback from agent_end",
        },
        {
          isChildLive: () => false,
          nowMs: () => now,
          getChildLastReply: async () => null,
          promptParent: async (_pid, msg) => {
            woken.push(msg);
          },
        },
      );
      await waitTicks(40);
      expect(woken.length).toBe(1);
      expect(woken[0]).toContain("action=review_submitted · verdict=landed");
      expect(woken[0]).toContain("立即进入阶段三实板跨块布线");
    } finally {
      db.delete(sessionsTable).where(eq(sessionsTable.id, childId)).run();
      db.delete(sessionsTable).where(eq(sessionsTable.id, parentId)).run();
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});

describe("v34 A5: advisor/engine.ts single short-backoff retry on transient network errors", () => {
  function makeConsultInput(
    streamSimpleImpl: (attempt: number, signal?: AbortSignal) => { result: () => Promise<unknown> },
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    let attempt = 0;
    const advisorModel = makeAdvisorModel();
    return {
      pi: { appendUsage: () => {} },
      ctx: {
        model: advisorModel,
        sessionManager: { getSessionId: () => "sess-retry-1" },
        modelRegistry: {
          find: (p: string, id: string) =>
            p === advisorModel.provider && id === advisorModel.id ? advisorModel : undefined,
          hasConfiguredAuth: () => true,
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
          streamSimple: (_m: unknown, _c: unknown, opts: { signal?: AbortSignal }) => {
            attempt += 1;
            return streamSimpleImpl(attempt, opts?.signal);
          },
        },
      },
      config: {
        enabled: true,
        provider: "anthropic",
        modelId: "claude-opus-4-6",
        mode: "tool",
        reviewSchedule: "steps",
        reviewEverySteps: 10,
        reviewIntervalMs: 240_000,
        stallTriggerEnabled: true,
        timeoutMs: 10_000,
      },
      triggerReason: "tool",
      sessionId: "sess-retry-1",
      systemPrompt: "sys",
      sourceMessages: [{ role: "user", content: "Check routing", timestamp: 1 }],
      systemPromptBuilder: () => "advisor-sys",
      retryDelayMs: 5,
      ...overrides,
    };
  }

  test("retries once on ECONNRESET and succeeds on attempt 2 (thrown error & stream errorMessage)", async () => {
    const engineMod = await importEdaToolsModule<AdvisorEngineModule>("advisor/engine.ts");

    let calls1 = 0;
    const res1 = await engineMod.runAdvisorConsultation(
      makeConsultInput((attempt) => {
        calls1 = attempt;
        if (attempt === 1) {
          return {
            result: async () => {
              throw new Error("read ECONNRESET");
            },
          };
        }
        return { result: async () => makeAssistantReply("Use route.qfn_escape first.") };
      }),
    );
    expect(calls1).toBe(2);
    expect(res1.settlement.outcome).toBe("advice");
    expect(res1.settlement.text).toBe("Use route.qfn_escape first.");

    // Also retries when provider settles with stopReason="error" & transient socket disconnected message
    let calls2 = 0;
    const res2 = await engineMod.runAdvisorConsultation(
      makeConsultInput((attempt) => {
        calls2 = attempt;
        if (attempt === 1) {
          return {
            result: async () =>
              makeAssistantReply("", {
                stopReason: "error",
                errorMessage: "socket disconnected before TLS established",
              }),
          };
        }
        return { result: async () => makeAssistantReply("Retry succeeded cleanly.") };
      }),
    );
    expect(calls2).toBe(2);
    expect(res2.settlement.outcome).toBe("advice");
    expect(res2.settlement.text).toBe("Retry succeeded cleanly.");

    // Caps at 1 retry (2 total attempts) if transient error persists
    let calls3 = 0;
    const res3 = await engineMod.runAdvisorConsultation(
      makeConsultInput((attempt) => {
        calls3 = attempt;
        return {
          result: async () => {
            throw new Error("connect ETIMEDOUT 10.0.0.1:443");
          },
        };
      }),
    );
    expect(calls3).toBe(2);
    expect(res3.settlement.outcome).toBe("provider_error");
  });

  test("does NOT retry on 401 auth, 429 quota, abort, or hard call timeout", async () => {
    const engineMod = await importEdaToolsModule<AdvisorEngineModule>("advisor/engine.ts");

    expect(engineMod.isTransientAdvisorNetworkError(new Error("read ECONNRESET"))).toBe(true);
    expect(engineMod.isTransientAdvisorNetworkError(new Error("fetch failed"))).toBe(true);
    expect(engineMod.isTransientAdvisorNetworkError(new Error("401 Unauthorized"))).toBe(false);
    expect(engineMod.isTransientAdvisorNetworkError(new Error("401 fetch failed"))).toBe(false);
    expect(engineMod.isTransientAdvisorNetworkError(new Error("429 quota exceeded"))).toBe(false);
    expect(engineMod.isTransientAdvisorNetworkError(new Error("Request aborted"))).toBe(false);

    // 401 auth error -> 1 attempt only
    let authCalls = 0;
    const resAuth = await engineMod.runAdvisorConsultation(
      makeConsultInput((attempt) => {
        authCalls = attempt;
        return {
          result: async () => {
            throw new Error("401 Unauthorized: invalid api key");
          },
        };
      }),
    );
    expect(authCalls).toBe(1);
    expect(resAuth.settlement.outcome).toBe("provider_error");

    // 429 quota error -> 1 attempt only
    let quotaCalls = 0;
    const resQuota = await engineMod.runAdvisorConsultation(
      makeConsultInput((attempt) => {
        quotaCalls = attempt;
        return {
          result: async () => {
            throw new Error("429 Too Many Requests: insufficient quota");
          },
        };
      }),
    );
    expect(quotaCalls).toBe(1);
    expect(resQuota.settlement.outcome).toBe("provider_error");

    // Aborted mid-call -> 1 attempt only, settles as cancelled
    const ac = new AbortController();
    let abortCalls = 0;
    const resAbort = await engineMod.runAdvisorConsultation(
      makeConsultInput(
        (attempt) => {
          abortCalls = attempt;
          ac.abort();
          return {
            result: async () => {
              throw new Error("fetch failed: ECONNRESET");
            },
          };
        },
        { signal: ac.signal },
      ),
    );
    expect(abortCalls).toBe(1);
    expect(resAbort.settlement.outcome).toBe("cancelled");
  });
});

describe("v34 A5: advisor/register.ts 3-round <1% Plateau Stop-Loss", () => {
  test("triggers plateau_stop_loss after 3 consecutive routing/rework calls with <1% net improvement while unresolved > 0", async () => {
    const regMod = await importEdaToolsModule<AdvisorRegisterModule>("advisor/register.ts");
    const det = new regMod.EdaStallDetector();

    // Call 1: 200 -> 199 (0.5% < 1%) -> streak 1, no trigger yet
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "route.rust_3d" },
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, meta: { before_unresolved: 200, after_unresolved: 199 } }),
        },
      ],
    });
    expect(det.getPendingStallReason()).toBeUndefined();

    // Call 2: 199 -> 198 (0.5% < 1%) -> streak 2, still no trigger (strictly improved so Signal 1 doesn't fire either)
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "route.rust_3d" },
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, meta: { before_unresolved: 199, after_unresolved: 198 } }),
        },
      ],
    });
    expect(det.getPendingStallReason()).toBeUndefined();

    // Call 3: 198 -> 197 (0.5% < 1%) -> streak 3 -> fires exact plateau_stop_loss reason!
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "place.rework_region" },
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, meta: { before_unresolved: 198, after_unresolved: 197 } }),
        },
      ],
    });
    expect(det.getPendingStallReason()).toBe(regMod.ADVISOR_PLATEAU_STOP_LOSS_REASON);

    // Meaningful progress (>= 1%, e.g. 197 -> 190 = 3.55%) resets plateau streak
    det.clearPendingTrigger();
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "route.rust_3d" },
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, meta: { before_unresolved: 197, after_unresolved: 190 } }),
        },
      ],
    });
    expect(det.getPendingStallReason()).toBeUndefined();

    // Tracking via unresolved[] array length without explicit before_unresolved
    det.reset();
    const makeUnresolved = (n: number) => Array.from({ length: n }, (_, i) => ({ net: `SIG_${i}` }));
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "route.rust_3d" },
      content: [{ type: "text", text: JSON.stringify({ ok: true, unresolved: makeUnresolved(150) }) }],
    });
    expect(det.getPendingStallReason()).toBeUndefined();
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "route.rust_3d" },
      content: [{ type: "text", text: JSON.stringify({ ok: true, unresolved: makeUnresolved(149) }) }],
    });
    expect(det.getPendingStallReason()).toBeUndefined();
    det.observeToolResult({
      toolName: "eda_pcb_tool_run",
      input: { mode: "tool", tool_id: "route.rust_3d" },
      content: [{ type: "text", text: JSON.stringify({ ok: true, unresolved: makeUnresolved(148) }) }],
    });
    expect(det.getPendingStallReason()).toBe(regMod.ADVISOR_PLATEAU_STOP_LOSS_REASON);
  });

  test("registerAdvisor forwards plateau_stop_loss closing note to advisor stream on turn_end", async () => {
    const regMod = await importEdaToolsModule<AdvisorRegisterModule>("advisor/register.ts");
    const piHome = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v34-plateau-"));
    try {
      fs.writeFileSync(
        path.join(piHome, "agent-advisor-config.json"),
        JSON.stringify({
          version: 1,
          globalEnabled: true,
          roles: {
            pcb_floorplan: {
              enabled: true,
              provider: "anthropic",
              modelId: "claude-opus-4-6",
              mode: "hybrid",
              reviewSchedule: "steps",
              reviewEverySteps: 50,
              reviewIntervalMs: 240_000,
              stallTriggerEnabled: true,
              timeoutMs: 30_000,
            },
          },
          updatedAt: 1,
        }),
        "utf8",
      );

      const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
      const advisorPrompts: string[] = [];
      const model = makeAdvisorModel();
      const pi = {
        on: (name: string, fn: (ev: unknown, ctx: unknown) => unknown) => {
          handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        },
        registerTool: () => {},
        getActiveTools: () => ["eda_advisor"],
        appendUsage: () => {},
        sendMessage: () => {},
      };
      const ctx = {
        cwd: piHome,
        model,
        getSystemPrompt: () => "sys",
        getContextUsage: () => ({ tokens: 10_000, contextWindow: 200_000, percent: 5 }),
        hasPendingMessages: () => false,
        sessionManager: {
          getSessionId: () => "sess-plateau-e2e",
          buildSessionProjection: () => ({ messages: [] }),
          getBranch: () => [],
        },
        modelRegistry: {
          find: () => model,
          hasConfiguredAuth: () => true,
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
          streamSimple: (
            _m: unknown,
            c: { messages: Array<{ content: Array<{ type: string; text?: string }> }> },
          ) => {
            const lastUser = c.messages.at(-1);
            const txt = (lastUser?.content ?? []).map((b) => b.text ?? "").join("\n");
            advisorPrompts.push(txt);
            return {
              result: async () =>
                makeAssistantReply("Switch to route.qfn_escape and route.edit_explicit."),
            };
          },
        },
      };

      regMod.registerAdvisor(pi, { role: "pcb_floorplan", piHomeDir: piHome, retryDelayMs: 5 });

      const emit = async (name: string, ev: unknown) => {
        let out: unknown;
        for (const fn of handlers.get(name) ?? []) {
          const r = await fn(ev, ctx);
          if (r !== undefined) out = r;
        }
        return out;
      };

      const history: unknown[] = [{ role: "user", content: "Route board", timestamp: 1 }];
      const stepPairs: Array<[number, number]> = [
        [200, 199],
        [199, 198],
        [198, 197],
      ];
      let lastTurnRes: { entries?: Array<{ details?: { triggerReason?: string } }> } | undefined;

      for (let i = 0; i < stepPairs.length; i += 1) {
        const [before, after] = stepPairs[i]!;
        const text = JSON.stringify({
          ok: true,
          meta: { before_unresolved: before, after_unresolved: after },
        });
        await emit("tool_result", {
          type: "tool_result",
          toolCallId: `tc_${i}`,
          toolName: "eda_pcb_tool_run",
          input: { mode: "tool", tool_id: "route.rust_3d" },
          content: [{ type: "text", text }],
          isError: false,
        });
        const aMsg = {
          role: "assistant",
          content: [{ type: "toolCall", id: `tc_${i}`, name: "eda_pcb_tool_run", arguments: {} }],
          stopReason: "toolUse",
          timestamp: 10 + i,
        };
        const trMsg = {
          role: "toolResult",
          toolCallId: `tc_${i}`,
          toolName: "eda_pcb_tool_run",
          content: [{ type: "text", text }],
          isError: false,
          timestamp: 11 + i,
        };
        history.push(aMsg, trMsg);
        lastTurnRes = (await emit("turn_end", {
          type: "turn_end",
          turnIndex: i + 1,
          message: aMsg,
          toolResults: [trMsg],
          entries: [],
          continue: true,
          outcome: "completed",
          context: { contextMessages: [...history], llmMessages: [...history] },
        })) as typeof lastTurnRes;

        if (i < 2) {
          expect(lastTurnRes).toBeUndefined();
        }
      }

      expect(lastTurnRes?.entries?.length).toBe(1);
      expect(lastTurnRes?.entries?.[0]?.details?.triggerReason).toBe("stall");
      expect(advisorPrompts.length).toBe(1);
      expect(advisorPrompts[0]).toContain("plateau_stop_loss: 连续3轮净进展<1%");
    } finally {
      fs.rmSync(piHome, { recursive: true, force: true });
    }
  });
});

describe("v34 A5: harness/earlyCompact.ts repeated unchanged read polling guard", () => {
  test("warns on >=3 consecutive unchanged reads of the same path and resets on content change or mutating tool", async () => {
    const ecMod = await importEdaToolsModule<EarlyCompactModule>("harness/earlyCompact.ts");
    const ctrl = new ecMod.EarlyCompactController({ role: "pcb_floorplan" });
    const contractPath = ".eda-agent/pcb-review-contract.json";
    const sameContent = [{ type: "text", text: '{"version":1,"copper_revision":169,"rounds":[]}' }];

    expect(ecMod.REPEATED_READ_POLL_THRESHOLD).toBe(3);

    // 1st & 2nd identical reads -> silent
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, sameContent)).toBeUndefined();
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, sameContent)).toBeUndefined();

    // Read-only subsession(status) between reads does NOT clear the polling streak
    expect(
      ctrl.observeReadToolResult("subsession", { action: "status" }, [
        { type: "text", text: '{"ok":true}' },
      ]),
    ).toBeUndefined();

    // 3rd identical read -> emits concise <system-reminder> warning
    const warn3 = ctrl.observeReadToolResult("read", { path: contractPath }, sameContent);
    expect(warn3).toBeDefined();
    expect(warn3).toContain("<system-reminder>");
    expect(warn3).toContain(contractPath);
    expect(warn3).toContain("3");
    expect(warn3).toContain("结束本轮");

    // 4th identical read -> continues warning with count 4
    const warn4 = ctrl.observeReadToolResult("read", { path: contractPath }, sameContent);
    expect(warn4).toContain("4");

    // Content changes -> resets streak to 1 (no warning)
    const updatedContent = [
      { type: "text", text: '{"version":1,"copper_revision":170,"rounds":[{"round":1}]}' },
    ];
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, updatedContent)).toBeUndefined();
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, updatedContent)).toBeUndefined();

    // Mutating tool in between resets streak -> next read starts fresh at 1
    expect(
      ctrl.observeReadToolResult(
        "eda_pcb_tool_run",
        { mode: "tool", tool_id: "route.rust_3d", apply: true },
        [],
      ),
    ).toBeUndefined();
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, updatedContent)).toBeUndefined();
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, updatedContent)).toBeUndefined();
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, updatedContent)).toContain("3");

    // Reading a different file resets the streak
    expect(
      ctrl.observeReadToolResult("read", { path: ".eda-agent/pcb-brief.yaml" }, [
        { type: "text", text: "a: 1" },
      ]),
    ).toBeUndefined();
    expect(ctrl.observeReadToolResult("read", { path: contractPath }, updatedContent)).toBeUndefined();
  });

  test("registerHarnessEfficiency appends <system-reminder> to tool_result on 3rd unchanged read", async () => {
    const hRegMod = await importEdaToolsModule<HarnessRegisterModule>("harness/register.ts");
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const pi = {
      on: (name: string, fn: (ev: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
      },
      getActiveTools: () => ["read"],
      getAllTools: () => [{ name: "read" }],
      setActiveTools: () => {},
    };

    hRegMod.registerHarnessEfficiency(pi, {
      role: "pcb_floorplan",
      readToolsEnabledState: () => ({ visionEnabled: false, ocrEnabled: false, memoryEnabled: true }),
    });

    const emitToolResult = (ev: unknown) => {
      let out: unknown;
      for (const fn of handlers.get("tool_result") ?? []) {
        const res = fn(ev, {});
        if (res !== undefined) out = res;
      }
      return out as { content?: Array<{ type: string; text?: string }> } | undefined;
    };

    const readEv = {
      type: "tool_result",
      toolName: "read",
      input: { path: ".eda-agent/pcb-review-contract.json" },
      content: [{ type: "text", text: '{"copper_revision":5}' }],
      isError: false,
    };

    expect(emitToolResult(readEv)).toBeUndefined();
    expect(emitToolResult(readEv)).toBeUndefined();
    const res3 = emitToolResult(readEv);
    expect(res3?.content?.length).toBe(2);
    expect(res3?.content?.[1]?.text).toContain("<system-reminder>");
    expect(res3?.content?.[1]?.text).toContain("pcb-review-contract.json");
  });
});

describe("v34 Module D: pcb-floorplan.md & pcb-layout.md routing hierarchy and ruler guidance", () => {
  const promptsDir = path.join(REPO_ROOT, "packages", "agent-assets", "prompts");

  test("pcb-floorplan.md documents 3-layer routing hierarchy, plateau stop-loss, and anti-read-polling", () => {
    const content = fs.readFileSync(path.join(promptsDir, "pcb-floorplan.md"), "utf8");
    for (const token of [
      "place.array",
      "place.relative",
      "route.qfn_escape",
      "route.power_fanout",
      "analyze.bundle_inspect",
      "route.bus_river",
      "route.rust_3d",
      "localDifftest",
      "route.prune_redundant",
      "route.gloss_45",
      "analyze.via_pockets",
      "analyze.part_escape_hints",
      "single_part_escape_hints",
      "BlockedAnchor",
      "90°/180°",
      "P1",
      "route.edit_explicit",
      "PCB_PrimitiveLine",
      "平台期 3 轮止损",
      "pcb-review-contract.json",
    ]) {
      expect(content).toContain(token);
    }
  });

  test("pcb-layout.md documents preferred sandbox layout rulers", () => {
    const content = fs.readFileSync(path.join(promptsDir, "pcb-layout.md"), "utf8");
    for (const token of [
      "place.relative",
      "place.array",
      "0.72 mm",
      "28 mil",
      "analyze.via_pockets",
      "analyze.bundle_inspect",
      "analyze.part_escape_hints",
      "single_part_escape_hints",
      "BlockedAnchor",
      "90°/180°",
      "P1",
      "apply=false",
    ]) {
      expect(content).toContain(token);
    }
  });
});
