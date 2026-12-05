import { describe, expect, test } from "bun:test";
import { createRuntimeOps } from "@/lib/control/runtime";
import { createPolicyEngine } from "@/lib/control/policy";
import { getDb } from "@/lib/db";
import type { AgentHost, AgentSession } from "@/lib/pi/host";
import type { RpcResponse } from "@/lib/pi/types";

function makeDeps(host: AgentHost) {
  return { host, db: getDb, now: Date.now, policy: createPolicyEngine() };
}

function makeStubHost(overrides: {
  live?: AgentSession | null;
  onEnsure?: () => void;
  onCancelDialogs?: (id: string) => number;
  onStop?: (id: string | null, opts?: { force?: boolean; reason?: string }) => boolean;
}): AgentHost {
  return {
    async ensure() {
      overrides.onEnsure?.();
      throw new Error("ensure should not be called on abort");
    },
    getLive() {
      return overrides.live ?? null;
    },
    subscribeRaw() {
      return () => {};
    },
    destroy() {},
    async listRunning() {
      return [];
    },
    stop(id, opts) {
      return overrides.onStop ? overrides.onStop(id, opts) : true;
    },
    cancelPendingDialogs(id) {
      return overrides.onCancelDialogs ? overrides.onCancelDialogs(id) : 0;
    },
    processLimits() {
      return { maxProcesses: 8, idleTimeoutMs: 0 };
    },
    async ensureGlobal() {
      throw new Error("unused");
    },
    async syncIfLive() {
      return null;
    },
    async readCachedMessages() {
      return [];
    },
  };
}

function makeStubSession(abortImpl: (opts?: { timeoutMs?: number }) => Promise<RpcResponse>): AgentSession {
  return {
    alive: true,
    pid: 12345,
    abort: abortImpl,
    prompt: async () => ({ type: "response", command: "prompt", success: true }),
    compact: async () => ({ type: "response", command: "compact", success: true }),
    bash: async () => ({ type: "response", command: "bash", success: true }),
    abortBash: async () => ({ type: "response", command: "abort_bash", success: true }),
    getState: async () => ({ type: "response", command: "get_state", success: true }),
    getSessionStats: async () => ({ type: "response", command: "get_session_stats", success: true }),
    getMessages: async () => ({ type: "response", command: "get_messages", success: true }),
    getAvailableModels: async () => ({ type: "response", command: "get_available_models", success: true }),
    getAvailableThinkingLevels: async () => ({
      type: "response",
      command: "get_available_thinking_levels",
      success: true,
    }),
    setModel: async () => ({ type: "response", command: "set_model", success: true }),
    setThinkingLevel: async () => ({ type: "response", command: "set_thinking_level", success: true }),
    setSessionName: async () => ({ type: "response", command: "set_session_name", success: true }),
    getTree: async () => ({ type: "response", command: "get_tree", success: true }),
    newSession: async () => ({ type: "response", command: "new_session", success: true }),
    switchSession: async () => ({ type: "response", command: "switch_session", success: true }),
    fork: async () => ({ type: "response", command: "fork", success: true }),
    clone: async () => ({ type: "response", command: "clone", success: true }),
    writeExtensionUi: () => {},
    sendRaw: async () => ({ type: "response", command: "raw", success: true }),
  };
}

describe("runtime abort reliability", () => {
  test("abort on an asleep session succeeds immediately without spawning", async () => {
    let ensured = false;
    const host = makeStubHost({
      live: null,
      onEnsure: () => {
        ensured = true;
      },
    });
    const ops = createRuntimeOps(makeDeps(host));
    const res = await ops.control("sess-asleep", { action: "abort" });
    expect(ensured).toBe(false);
    expect(res.response?.success).toBe(true);
    expect((res.response?.data as { alreadyStopped?: boolean })?.alreadyStopped).toBe(true);
  });

  test("abort cancels pending dialogs BEFORE sending RPC abort", async () => {
    const order: string[] = [];
    const live = makeStubSession(async (opts) => {
      order.push(`abort:${opts?.timeoutMs}`);
      return { type: "response", command: "abort", success: true };
    });
    const host = makeStubHost({
      live,
      onCancelDialogs: (id) => {
        order.push(`cancelDialogs:${id}`);
        return 1;
      },
    });
    const ops = createRuntimeOps(makeDeps(host));
    const res = await ops.control("sess-dialog", { action: "abort" });
    expect(res.response?.success).toBe(true);
    expect(order).toEqual(["cancelDialogs:sess-dialog", "abort:5000"]);
  });

  test("wedged abort timeout automatically escalates to force-stop with reason='aborted'", async () => {
    const stopped: Array<{ id: string | null; opts?: { force?: boolean; reason?: string } }> = [];
    const live = makeStubSession(async () => {
      throw new Error("pi RPC timed out (abort, 5000ms)");
    });
    const host = makeStubHost({
      live,
      onStop: (id, opts) => {
        stopped.push({ id, opts });
        return true;
      },
    });
    const ops = createRuntimeOps(makeDeps(host));
    const res = await ops.control("sess-wedged", { action: "abort" });
    expect(res.response?.success).toBe(true);
    expect((res.response?.data as { escalated?: boolean })?.escalated).toBe(true);
    expect(stopped).toEqual([{ id: "sess-wedged", opts: { force: true, reason: "aborted" } }]);
  });

  test("explicit force=true immediately force-stops without waiting for RPC abort", async () => {
    let rpcAbortCalled = false;
    const stopped: Array<{ id: string | null; opts?: { force?: boolean; reason?: string } }> = [];
    const live = makeStubSession(async () => {
      rpcAbortCalled = true;
      return { type: "response", command: "abort", success: true };
    });
    const host = makeStubHost({
      live,
      onStop: (id, opts) => {
        stopped.push({ id, opts });
        return true;
      },
    });
    const ops = createRuntimeOps(makeDeps(host));
    const res = await ops.control("sess-force", { action: "abort", force: true });
    expect(rpcAbortCalled).toBe(false);
    expect(res.response?.success).toBe(true);
    expect((res.response?.data as { forced?: boolean })?.forced).toBe(true);
    expect(stopped).toEqual([{ id: "sess-force", opts: { force: true, reason: "aborted" } }]);
  });
});
