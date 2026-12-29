/**
 * Runtime session operations: start, prompt, abort, compact, bash, model,
 * lifecycle, dialogs, tree.
 *
 * Status codes are frozen to today's HTTP adapter behavior (locked by
 * `test/http-contract/**`): every `ensure`-path failure is a 500 by default,
 * steer/follow_up failures are always 409, and a default prompt only 409s when
 * the error text looks like a busy agent.
 */

import fs from "node:fs/promises";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { messages as messagesTable, sessions as sessionsTable } from "@/lib/db/schema";
import { exportTempPath } from "@/lib/export-html";
import { rewindPiSessionJsonl } from "@/lib/pi/rewind";
import { ControlError } from "./errors";
import { enrichModelsWithCapabilities } from "./modelCapabilities";
import type { MutatingKind } from "./policy";
import type { RpcResponse } from "@/lib/pi/types";
import type {
  CallContext,
  DialogAnswer,
  ModelListing,
  PromptInput,
  SessionRecord,
  Unsubscribe,
} from "./types";
import { UI_CTX } from "./types";
import type { ControlDeps } from "./plane";

/** The busy regex lifted verbatim from the old prompt route. */
const BUSY_RX = /streaming|already|busy|queue/i;

const READ_ONLY_CONTROL = [
  "get_commands",
  "get_fork_messages",
  "get_last_assistant_text",
];

export interface RuntimeOps {
  start(
    id: string,
    ctx?: CallContext,
  ): Promise<{ started: boolean; live: boolean }>;
  prompt(
    id: string,
    input: PromptInput,
    ctx?: CallContext,
  ): Promise<{ response: RpcResponse }>;
  abort(
    id: string,
    ctx?: CallContext,
    opts?: { force?: boolean; timeoutMs?: number },
  ): Promise<{ response: RpcResponse }>;
  compact(
    id: string,
    opts?: { customInstructions?: string },
    ctx?: CallContext,
  ): Promise<{ response: RpcResponse }>;
  bash(id: string, command: string, ctx?: CallContext): Promise<{ result: unknown }>;
  abortBash(id: string, ctx?: CallContext): Promise<{ response: RpcResponse }>;
  getModel(id: string, ctx?: CallContext): Promise<ModelListing>;
  setModel(
    id: string,
    input: { provider?: string; modelId: string; level?: string },
    ctx?: CallContext,
  ): Promise<{ response: RpcResponse; model?: unknown }>;
  setThinkingLevel(
    id: string,
    level: string,
    ctx?: CallContext,
  ): Promise<{ response: RpcResponse }>;
  control(
    id: string,
    body: { action: string } & Record<string, unknown>,
    ctx?: CallContext,
  ): Promise<{ response: RpcResponse | null; live?: boolean }>;
  lifecycle(
    id: string,
    body: { op: "new_session" | "switch_session" | "fork" | "clone" | "rewind" } &
      Record<string, unknown>,
    ctx?: CallContext,
  ): Promise<{
    response: RpcResponse;
    clonedSession?: SessionRecord;
    rewound?: { keptCount: number; removedCount: number; adjustedCut: boolean };
  }>;
  answerDialog(
    id: string,
    body: DialogAnswer,
    ctx?: CallContext,
  ): Promise<{ sent: true }>;
  pauseDialogAfk(
    id: string,
    dialogId: string,
    ctx?: CallContext,
  ): Promise<{ paused: boolean }>;
  syncAfkSettings(settings: { enabled: boolean; timeoutSec: number }): void;
  getTree(id: string, ctx?: CallContext): Promise<{ tree: unknown }>;
}

function responseError(res: RpcResponse, fallback: string): ControlError {
  return new ControlError("internal", String(res.error ?? fallback), { status: 500 });
}

export function createRuntimeOps(deps: ControlDeps): RuntimeOps {
  const { host, policy } = deps;
  /** Tracks active supervisor-initiated turns per (fromSessionId::targetSessionId) so steer interventions reuse the live slot instead of double-counting fan-out. */
  const activeSupervisedPairs = new Map<string, number>();

  function guard(ctx: CallContext, id: string, kind: MutatingKind): void {
    policy.assertAllowed(ctx, id, kind);
  }

  function mapPromptFailure(
    res: RpcResponse,
    mode: NonNullable<PromptInput["mode"]>,
  ): ControlError {
    if (mode === "steer") {
      return new ControlError("conflict", String(res.error ?? "steer failed"), {
        status: 409,
      });
    }
    if (mode === "follow_up") {
      return new ControlError("conflict", String(res.error ?? "follow_up failed"), {
        status: 409,
      });
    }
    const errText = String(res.error ?? "prompt rejected");
    // Agent busy without streamingBehavior -> 409 so the UI can offer queueing.
    const busy = BUSY_RX.test(errText);
    return new ControlError(busy ? "conflict" : "bad_request", errText, {
      status: busy ? 409 : 400,
    });
  }

  const ops: RuntimeOps = {
    async start(id, ctx = UI_CTX) {
      guard(ctx, id, "prompt");
      // `ensureClient` throws `Session not found` for a missing row; mapControlError
      // turns that into a 500, matching today's start route.
      const session = await host.ensure(id);
      return { started: true, live: session.alive };
    },

    async prompt(id, input, ctx = UI_CTX) {
      const message = input.message?.trim() ?? "";
      if (!message && !(input.images?.length)) {
        throw new ControlError("bad_request", "Message is required", { status: 400 });
      }
      const mode: NonNullable<PromptInput["mode"]> = input.mode ?? "prompt";
      const supervised = ctx.source === "supervisor" && Boolean(ctx.fromSessionId);
      const pairKey = supervised ? `${ctx.fromSessionId}::${id}` : null;
      const isSteerIntervention = input.streamingBehavior === "steer" || mode === "steer";
      const reusingActiveTargetSlot = Boolean(
        isSteerIntervention && pairKey && (activeSupervisedPairs.get(pairKey) ?? 0) > 0,
      );

      // Steer intervention on a child that already holds an active supervisor turn from this
      // parent still enforces self-prompt / cycle guards, but reuses its existing fan-out slot.
      guard(ctx, id, reusingActiveTargetSlot ? "lifecycle" : "prompt");
      // Never log message text (prompt bodies stay out of logs).
      console.log(`[control] prompt session=${id} mode=${mode}`);
      const session = await host.ensure(id);

      const send = () => session.prompt({ ...input, message });

      if (!supervised || reusingActiveTargetSlot) {
        const res = await send();
        if (!res.success) throw mapPromptFailure(res, mode);
        return { response: res };
      }

      // Supervisor: listen-before-send. One turn emits message_end + turn_end +
      // agent_end + agent_settled, and a fast fake/real turn may settle in the
      // same stdout chunk as the RPC response — so the listener must exist
      // before the send and release at most once.
      let off: Unsubscribe = () => {};
      let releaseSlot: () => void = () => {};
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        if (pairKey) {
          const nextPair = (activeSupervisedPairs.get(pairKey) ?? 0) - 1;
          if (nextPair <= 0) activeSupervisedPairs.delete(pairKey);
          else activeSupervisedPairs.set(pairKey, nextPair);
        }
        releaseSlot();
        off();
      };
      off = host.subscribeRaw(id, (ev) => {
        if (ev.type === "agent_settled" || ev.type === "client_exit") release();
      });
      releaseSlot = policy.acquirePrompt(ctx);
      if (pairKey) {
        activeSupervisedPairs.set(pairKey, (activeSupervisedPairs.get(pairKey) ?? 0) + 1);
      }

      try {
        const res = await send();
        if (!res.success) {
          release();
          throw mapPromptFailure(res, mode);
        }
        // If settle already ran during the await, release() already ran.
        return { response: res };
      } catch (err) {
        release();
        throw err;
      }
    },

    async abort(id, ctx = UI_CTX, opts = {}) {
      guard(ctx, id, "bash");
      const live = host.getLive(id);
      if (!live) {
        return {
          response: {
            type: "response",
            command: "abort",
            success: true,
            data: { alreadyStopped: true },
          },
        };
      }

      // Unblock any pending ask_user / editor / select dialog BEFORE aborting
      // so pi's `session.abort()` -> `waitForIdle()` never deadlocks on UI input.
      host.cancelPendingDialogs?.(id);

      if (opts.force) {
        host.stop(id, { force: true, reason: "aborted" });
        return {
          response: {
            type: "response",
            command: "abort",
            success: true,
            data: { escalated: true, forced: true },
          },
        };
      }

      const graceMs =
        typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 5_000;
      try {
        const res = await live.abort({ timeoutMs: graceMs });
        if (res.success) {
          void host.syncIfLive(id).catch(() => {});
          return { response: res };
        }
      } catch {
        // Graceful abort timed out or failed (e.g., stuck MCP tool or unresponsive stream) —
        // escalate by recycling the wedged pi subprocess (session .jsonl is preserved on disk).
      }

      host.stop(id, { force: true, reason: "aborted" });
      return {
        response: {
          type: "response",
          command: "abort",
          success: true,
          data: { escalated: true },
        },
      };
    },

    async compact(id, opts = {}, ctx = UI_CTX) {
      guard(ctx, id, "bash");
      const session = await host.ensure(id);
      const res = await session.compact(opts);
      if (!res.success) throw responseError(res, "compact failed");
      void host.syncIfLive(id).catch(() => {});
      return { response: res };
    },

    async bash(id, command, ctx = UI_CTX) {
      if (!command?.trim()) {
        throw new ControlError("bad_request", "command is required", { status: 400 });
      }
      guard(ctx, id, "bash");
      const session = await host.ensure(id);
      const res = await session.bash(command);
      if (!res.success) throw responseError(res, "bash failed");
      return { result: res.data };
    },

    async abortBash(id, ctx = UI_CTX) {
      guard(ctx, id, "bash");
      const session = await host.ensure(id);
      const res = await session.abortBash();
      if (!res.success) throw responseError(res, "abort_bash failed");
      return { response: res };
    },

    async getModel(id, ctx = UI_CTX) {
      guard(ctx, id, "prompt");
      // NB: today's GET /model spawns (ModelPicker `onOpen`). Do not "fix" it.
      const session = await host.ensure(id);
      const [modelsRes, stateRes] = await Promise.all([
        session.getAvailableModels(),
        session.getState(),
      ]);
      if (!modelsRes.success) {
        throw new ControlError(
          "internal",
          String(modelsRes.error ?? "failed to list models"),
          { status: 500 },
        );
      }
      let thinkingLevels: string[] | null = null;
      try {
        const lv = await session.getAvailableThinkingLevels();
        if (lv.success) thinkingLevels = (lv.data as { levels?: string[] })?.levels ?? null;
      } catch {
        /* ignore */
      }
      const rawModels = ((modelsRes.data as { models?: unknown })?.models ??
        []) as ModelListing["models"];
      return {
        models: enrichModelsWithCapabilities(rawModels),
        state: stateRes.data,
        thinkingLevels,
      };
    },

    async setModel(id, input, ctx = UI_CTX) {
      guard(ctx, id, "prompt");
      const session = await host.ensure(id);
      const db = await deps.db();

      if (input.level && !input.modelId) {
        const res = await session.setThinkingLevel(input.level);
        if (!res.success) {
          throw new ControlError(
            "bad_request",
            String(res.error ?? "set_thinking_level failed"),
            { status: 400 },
          );
        }
        db.update(sessionsTable)
          .set({ thinkingLevel: input.level, updatedAt: deps.now() })
          .where(eq(sessionsTable.id, id))
          .run();
        return { response: res };
      }

      if (!input.modelId) {
        throw new ControlError("bad_request", "modelId is required", { status: 400 });
      }
      const res = await session.setModel({
        provider: input.provider,
        modelId: input.modelId,
      });
      if (!res.success) {
        throw new ControlError("bad_request", String(res.error ?? "set_model failed"), {
          status: 400,
        });
      }
      if (input.level) {
        const lvRes = await session.setThinkingLevel(input.level);
        if (!lvRes.success) {
          throw new ControlError(
            "bad_request",
            String(lvRes.error ?? "set_thinking_level failed"),
            { status: 400 },
          );
        }
      }
      // Read back the effective (possibly clamped) thinkingLevel from Pi so SQLite stays accurate.
      let effectiveThinking: string | undefined = input.level || undefined;
      try {
        const stateRes = await session.getState();
        const st = (stateRes.data ?? {}) as Record<string, unknown>;
        if (stateRes.success && typeof st.thinkingLevel === "string" && st.thinkingLevel) {
          effectiveThinking = st.thinkingLevel;
        }
      } catch {
        /* non-fatal: keep requested level if getState unavailable */
      }
      db.update(sessionsTable)
        .set({
          provider: input.provider ?? null,
          modelId: input.modelId,
          ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
          updatedAt: deps.now(),
        })
        .where(eq(sessionsTable.id, id))
        .run();
      return { response: res, model: res.data };
    },

    async setThinkingLevel(id, level, ctx = UI_CTX) {
      const out = await ops.setModel(id, { modelId: "", level }, ctx);
      return { response: out.response };
    },

    async control(id, body, ctx = UI_CTX) {
      const action = String(body.action ?? "");

      // Read-only introspection: a sleeping session must not spawn just to be
      // asked what it could do — the UI refetches after the composer starts it.
      if (READ_ONLY_CONTROL.includes(action)) {
        const live = host.getLive(id);
        if (!live) return { response: null, live: false };
        const res = await live.sendRaw({ type: action });
        if (!res.success) throw responseError(res, `${action} failed`);
        return { response: res, live: true };
      }

      guard(ctx, id, "bash");

      // Handle `abort` before `host.ensure(id)` so stopping an asleep/already-exited
      // session never spawns a brand-new pi subprocess just to abort it.
      if (action === "abort") {
        const { response } = await ops.abort(id, ctx, {
          force: body.force === true,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
        });
        return { response };
      }

      const session = await host.ensure(id);

      switch (action) {
        case "compact": {
          const { response } = await ops.compact(
            id,
            {
              customInstructions:
                typeof body.customInstructions === "string"
                  ? body.customInstructions
                  : undefined,
            },
            ctx,
          );
          return { response };
        }
        case "clear_queue": {
          const res = await session.sendRaw({ type: action });
          if (!res.success) throw responseError(res, "clear_queue failed");
          return { response: res };
        }
        case "set_auto_compaction":
        case "set_auto_retry":
        case "set_steering_mode":
        case "set_follow_up_mode": {
          const res = await session.sendRaw({ type: action, ...body, action: undefined });
          if (!res.success) throw responseError(res, `${action} failed`);
          return { response: res };
        }
        case "abort_retry": {
          const res = await session.sendRaw({ type: action });
          if (!res.success) throw responseError(res, `${action} failed`);
          return { response: res, live: true };
        }
        case "export_html": {
          // pi defaults to `${cwd}/pi-session-…_….html`; stage in the temp
          // dir instead so an export never pollutes the user's project. The
          // browser then downloads it from GET /api/sessions/[id]/export.
          const outputPath =
            typeof body.outputPath === "string" && body.outputPath
              ? body.outputPath
              : exportTempPath(id);
          const res = await session.sendRaw({
            type: "export_html",
            outputPath,
          });
          if (!res.success) throw responseError(res, "export failed");
          return { response: res };
        }
        default:
          throw new ControlError(
            "bad_request",
            `Unknown action: ${action || "(missing)"}`,
            { status: 400 },
          );
      }
    },

    async lifecycle(id, body, ctx = UI_CTX) {
      guard(ctx, id, "lifecycle");
      const db = await deps.db();
      const op = String(body.op ?? "");

      // `rewind` rewrites pi's JSONL file cleanly WITHOUT spawning a new process first.
      if (op === "rewind") {
        const keepCount =
          typeof body.keepCount === "number" && Number.isInteger(body.keepCount) && body.keepCount >= 0
            ? body.keepCount
            : undefined;
        const targetTimestamp =
          typeof body.targetTimestamp === "number" && Number.isFinite(body.targetTimestamp)
            ? body.targetTimestamp
            : undefined;
        const targetRole =
          typeof body.targetRole === "string" && body.targetRole.trim()
            ? body.targetRole.trim()
            : undefined;
        const mode = body.mode === "error_recovery" ? "error_recovery" : "before";

        if (keepCount === undefined && targetTimestamp === undefined) {
          throw new ControlError("bad_request", "keepCount or targetTimestamp is required", {
            status: 400,
          });
        }

        const row = db
          .select()
          .from(sessionsTable)
          .where(eq(sessionsTable.id, id))
          .get();
        if (!row) {
          throw new ControlError("not_found", `Session not found: ${id}`, { status: 404 });
        }
        if (!row.piSessionFile) {
          throw new ControlError("bad_request", "Session has no persisted history file to rewind", {
            status: 400,
          });
        }

        // Stop any live pi subprocess so it won't overwrite the rewound JSONL or hold stale memory.
        host.cancelPendingDialogs?.(id);
        host.stop(id, { reason: "rewound" });

        let rawJsonl: string;
        try {
          rawJsonl = await fs.readFile(row.piSessionFile, "utf8");
        } catch (err) {
          throw new ControlError(
            "internal",
            `Failed to read session file for rewind: ${err instanceof Error ? err.message : String(err)}`,
            { status: 500 },
          );
        }

        const res = rewindPiSessionJsonl(rawJsonl, {
          keepCount,
          targetTimestamp,
          targetRole,
          mode,
        });

        // Keep a single non-.jsonl backup sidecar and atomically replace the session file.
        try {
          await fs.writeFile(`${row.piSessionFile}.rewind-bak`, rawJsonl, "utf8");
        } catch {
          /* best-effort backup */
        }
        const tmpPath = `${row.piSessionFile}.rewind-${Date.now()}.tmp`;
        await fs.writeFile(tmpPath, res.jsonl, "utf8");
        await fs.rename(tmpPath, row.piSessionFile);

        // Mirror kept messages directly into SQLite cache and clear stale turn timing.
        if (host.replaceCachedMessages) {
          await host.replaceCachedMessages(id, res.keptMessages);
        } else {
          db.delete(messagesTable).where(eq(messagesTable.sessionId, id)).run();
          for (const m of res.keptMessages) {
            const role =
              typeof (m as { role?: unknown }).role === "string"
                ? String((m as { role?: unknown }).role)
                : "unknown";
            const ts =
              typeof (m as { timestamp?: unknown }).timestamp === "number"
                ? Number((m as { timestamp?: unknown }).timestamp)
                : deps.now();
            db.insert(messagesTable)
              .values({
                sessionId: id,
                role,
                contentJson: JSON.stringify((m as { content?: unknown }).content ?? []),
                rawJson: JSON.stringify(m),
                timestamp: ts,
              })
              .run();
          }
        }

        db.update(sessionsTable)
          .set({ lastTurnMs: null, updatedAt: deps.now() })
          .where(eq(sessionsTable.id, id))
          .run();

        const rewound = {
          keptCount: res.keptMessageCount,
          removedCount: res.removedMessageCount,
          adjustedCut: res.adjustedCut,
        };
        return {
          response: {
            id: `rewind-${deps.now()}`,
            type: "response",
            command: "rewind",
            success: true,
            data: rewound,
          },
          rewound,
        };
      }

      const session = await host.ensure(id);

      switch (op) {
        case "new_session": {
          const res = await session.newSession({
            parentSession:
              typeof body.parentSession === "string" ? body.parentSession : undefined,
          });
          if (!res.success) throw responseError(res, "new_session failed");
          // Refresh pi ids + clear local message cache (fresh conversation).
          try {
            const st = await session.getState();
            if (st.success) {
              const d = (st.data ?? {}) as Record<string, unknown>;
              db.update(sessionsTable)
                .set({
                  piSessionId: typeof d.sessionId === "string" ? d.sessionId : null,
                  piSessionFile: typeof d.sessionFile === "string" ? d.sessionFile : null,
                  // Fresh conversation: the previous turn's timing no longer
                  // describes anything on screen.
                  lastTurnMs: null,
                  updatedAt: deps.now(),
                })
                .where(eq(sessionsTable.id, id))
                .run();
            }
          } catch {
            /* ignore */
          }
          void host.syncIfLive(id).catch(() => {});
          return { response: res };
        }

        case "switch_session": {
          if (typeof body.sessionPath !== "string" || !body.sessionPath) {
            throw new ControlError("bad_request", "sessionPath is required", {
              status: 400,
            });
          }
          const res = await session.switchSession(body.sessionPath);
          if (!res.success) throw responseError(res, "switch_session failed");
          void host.syncIfLive(id).catch(() => {});
          return { response: res };
        }

        case "fork": {
          if (typeof body.entryId !== "string" || !body.entryId) {
            throw new ControlError("bad_request", "entryId is required", { status: 400 });
          }
          const res = await session.fork(body.entryId);
          if (!res.success) throw responseError(res, "fork failed");
          void host.syncIfLive(id).catch(() => {});
          return { response: res };
        }

        case "clone": {
          // Clone duplicates the branch into a *new pi session file* inside the
          // same RPC process. We surface it as a new web session row so the
          // sidebar keeps a 1:1 mapping of web session -> visible conversation.
          const res = await session.clone();
          if (!res.success) throw responseError(res, "clone failed");
          try {
            const st = await session.getState();
            const d = (st.success ? (st.data as Record<string, unknown>) : {}) as Record<
              string,
              unknown
            >;
            const piFile = typeof d.sessionFile === "string" ? d.sessionFile : null;
            const piSid = typeof d.sessionId === "string" ? d.sessionId : null;
            const src = db
              .select()
              .from(sessionsTable)
              .where(eq(sessionsTable.id, id))
              .get();
            if (src && piFile && piFile !== src.piSessionFile) {
              const newId = nanoid(12);
              const now = deps.now();
              db.insert(sessionsTable)
                .values({
                  id: newId,
                  name: `${src.name} (clone)`,
                  cwd: src.cwd,
                  designDomain: src.designDomain,
                  agentRole: src.agentRole,
                  provider: src.provider,
                  modelId: src.modelId,
                  thinkingLevel: src.thinkingLevel,
                  piSessionId: piSid,
                  piSessionFile: piFile,
                  createdAt: now,
                  updatedAt: now,
                })
                .run();
              // Point the old web session back at its original file.
              if (src.piSessionFile) {
                try {
                  await session.switchSession(src.piSessionFile);
                } catch {
                  /* ignore */
                }
              }
              host.destroy(newId);
              const created = db
                .select()
                .from(sessionsTable)
                .where(eq(sessionsTable.id, newId))
                .get();
              return { response: res, clonedSession: created };
            }
          } catch {
            /* fall through */
          }
          void host.syncIfLive(id).catch(() => {});
          return { response: res };
        }

        default:
          throw new ControlError("bad_request", `Unknown op: ${op || "(missing)"}`, {
            status: 400,
          });
      }
    },

    async answerDialog(id, body, ctx = UI_CTX) {
      guard(ctx, id, "prompt");
      if (!body.id) {
        throw new ControlError("bad_request", "Dialog id is required", { status: 400 });
      }
      const session = await host.ensure(id);
      const payload: Record<string, unknown> = { id: body.id };
      if (body.cancelled) payload.cancelled = true;
      else if (typeof body.confirmed === "boolean") payload.confirmed = body.confirmed;
      else if (typeof body.value === "string") payload.value = body.value;
      else {
        throw new ControlError(
          "bad_request",
          "Provide value, confirmed, or cancelled",
          { status: 400 },
        );
      }
      session.writeExtensionUi(payload);
      return { sent: true };
    },

    async pauseDialogAfk(id, dialogId, ctx = UI_CTX) {
      guard(ctx, id, "prompt");
      if (!dialogId) {
        throw new ControlError("bad_request", "Dialog id is required", { status: 400 });
      }
      return { paused: Boolean(host.pauseDialogAfk?.(id, dialogId)) };
    },

    syncAfkSettings(settings) {
      host.syncAfkSettings?.(settings);
    },

    async getTree(id, ctx = UI_CTX) {
      guard(ctx, id, "prompt");
      const session = await host.ensure(id);
      const res = await session.getTree();
      if (!res.success) throw responseError(res, "get_tree failed");
      return { tree: res.data };
    },
  };

  return ops;
}
