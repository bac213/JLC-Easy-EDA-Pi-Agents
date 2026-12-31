import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { getDb } from "../db";
import { Emitter } from "../emitter";
import { dirExists } from "../files";
import { assertBunRuntime } from "../runtime";
import { messages as messagesTable, sessions as sessionsTable } from "../db/schema";
import { piIdleTimeoutMs, piMaxProcesses } from "./env";
import {
  recoverTruncatedRow,
  serializeMessageForCache,
} from "./message-cache";
import { PiRpcClient } from "./rpc-client";
import { buildRoleSpawnConfig, normalizeAgentRole } from "./roles";
import { ensurePdfReaderMcpServer } from "./mcp-config";
import { repairModelsJsonFileSync } from "./modelsConfig";
import { registerAgentIdentity, revokeAgentIdentity } from "./identityClient";
import {
  DEFAULT_ASK_USER_AFK_SETTINGS,
  buildAutoAnswerPayloadForDialog,
  sanitizeAskUserAfkSettings,
  type AskUserAfkSettings,
} from "../ask-user-afk";
import { readAskUserAfkSettings } from "../control/afkSettings";
import type { PiEvent, RpcResponse } from "./types";
import type { AgentMessage, ProcessLimits, RunningProcessInfo } from "../control/types";

/** Project-local agent assets (selection memory, checkpoints) live here. */
export const PROJECT_AGENT_DIR = ".eda-agent";
/** Sessions of a half-offline project stay inside the project folder. */
export const PROJECT_SESSION_SUBDIR = "sessions";

/**
 * True when `cwd` is a half-offline EasyEDA project folder: it holds a
 * `<project>.eprj3` index file next to its sources. Such a project is its own
 * workspace, so its conversations belong inside it (`.eda-agent/sessions`)
 * instead of the shared pi home. Online shadow workspaces have no `.eprj3`
 * index and keep the previous behaviour.
 */
export async function isEprj3Workspace(cwd: string): Promise<boolean> {
  assertBunRuntime("fs");
  try {
    for await (const name of new Bun.Glob("*.eprj3").scan({ cwd })) {
      if (name) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** `<cwd>/.eda-agent/sessions`, created on demand. Null when it cannot be made. */
export async function ensureProjectSessionDir(cwd: string): Promise<string | null> {
  const dir = path.join(cwd, PROJECT_AGENT_DIR, PROJECT_SESSION_SUBDIR);
  try {
    await mkdir(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

/** `--session-dir` for a fresh half-offline project session, else null. */
async function projectSessionDir(cwd: string): Promise<string | null> {
  if (!(await isEprj3Workspace(cwd))) return null;
  return ensureProjectSessionDir(cwd);
}


const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

/** When each pending dialog event was first seen (for "waiting since" UI). */
const dialogSeenAt = new WeakMap<PiEvent, number>();
/** Scheduled server-side auto-confirm deadline (ms epoch) when AFK mode is armed. */
const dialogAutoConfirmAt = new WeakMap<PiEvent, number>();
/** Pending dialogs explicitly paused/held by a user interaction so AFK won't steal focus. */
const dialogAfkPaused = new WeakSet<PiEvent>();

/** Human title for a pending dialog: ask_user batch title → dialog title → message. */
function dialogTitle(ev: PiEvent): string {
  const prefill = typeof ev.prefill === "string" ? ev.prefill : "";
  if (prefill.includes("__eda_ask_user_v1")) {
    try {
      const parsed = JSON.parse(prefill) as {
        title?: unknown;
        questions?: Array<{ question?: unknown }>;
      };
      if (typeof parsed.title === "string" && parsed.title.trim()) return parsed.title.trim();
      const q = parsed.questions?.[0]?.question;
      if (typeof q === "string" && q.trim()) return q.trim();
    } catch {
      /* fall through */
    }
  }
  for (const k of ["title", "message"] as const) {
    const v = ev[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

interface ManagedEntry {
  webId: string;
  /** Null when never spawned or after idle reap — entry (and SSE
   *  subscribers) survive so respawn is transparent. */
  client: PiRpcClient | null;
  cwd: string;
  emitter: Emitter;
  detach: () => void;
  lastSeen: number;
  /** True while the agent is working (agent_start..agent_settled) or
   *  compacting — such entries are never reaped or evicted. */
  busy: boolean;
  lastActivity: number;
  /** When the current child process was spawned (for the process panel). */
  startedAt: number;
  /** Wall-clock start of the in-flight agent turn (first `agent_start`). */
  turnStartedAt: number | null;
  /** Unanswered extension_ui_request dialogs (ask_user / select / confirm / input / editor)
   *  cached so late-joining SSE clients (e.g. background subsessions or page refresh) immediately receive them. */
  pendingDialogs: Map<string, PiEvent>;
}

export interface SessionIdentityScope {
  moduleId?: string | null;
  reworkRefs?: string[] | null;
  dispatchEpoch?: number | null;
  targetPageUuid?: string | null;
  taskId?: string | null;
}

interface AfkRuntimeState {
  settings: AskUserAfkSettings;
  loaded: boolean;
  loading: Promise<void> | null;
  enabledAt: number;
}

declare global {
  var __pinionManaged: Map<string, ManagedEntry> | undefined;
  var __pinionInflight: Map<string, Promise<PiRpcClient>> | undefined;
  var __pinionSessionScopes: Map<string, SessionIdentityScope> | undefined;
  var __pinionGlobalClient: PiRpcClient | undefined;
  var __pinionGlobalDetach: (() => void) | undefined;
  var __pinionGlobalStartedAt: number | undefined;
  var __pinionSweeperStarted: boolean | undefined;
  var __pinionAfkState: AfkRuntimeState | undefined;
  var __pinionAfkTimers: Map<string, ReturnType<typeof setTimeout>> | undefined;
}

function managedMap(): Map<string, ManagedEntry> {
  if (!globalThis.__pinionManaged) globalThis.__pinionManaged = new Map();
  return globalThis.__pinionManaged;
}

function afkState(): AfkRuntimeState {
  if (!globalThis.__pinionAfkState) {
    globalThis.__pinionAfkState = {
      settings: { ...DEFAULT_ASK_USER_AFK_SETTINGS },
      loaded: false,
      loading: null,
      enabledAt: 0,
    };
  }
  return globalThis.__pinionAfkState;
}

function afkTimers(): Map<string, ReturnType<typeof setTimeout>> {
  if (!globalThis.__pinionAfkTimers) globalThis.__pinionAfkTimers = new Map();
  return globalThis.__pinionAfkTimers;
}

function afkTimerKey(webId: string, dialogId: string): string {
  return `${webId}\0${dialogId}`;
}

function clearDialogAfkTimer(webId: string, dialogId: string, ev?: PiEvent): void {
  const key = afkTimerKey(webId, dialogId);
  const timer = afkTimers().get(key);
  if (timer) {
    clearTimeout(timer);
    afkTimers().delete(key);
  }
  if (ev) dialogAutoConfirmAt.delete(ev);
}

function clearAllSessionAfkTimers(webId: string): void {
  const prefix = `${webId}\0`;
  for (const [key, timer] of afkTimers()) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer);
      afkTimers().delete(key);
    }
  }
}

function executeAutoConfirmDialog(webId: string, dialogId: string, expectedEv: PiEvent): void {
  const entry = managedMap().get(webId);
  if (!entry?.client?.alive) return;
  const current = entry.pendingDialogs.get(dialogId);
  if (current !== expectedEv) return;
  if (dialogAfkPaused.has(expectedEv)) return;
  if (!afkState().settings.enabled) return;

  const autoAnswer = buildAutoAnswerPayloadForDialog(expectedEv as never);
  if (!autoAnswer) return;

  clearDialogAfkTimer(webId, dialogId, expectedEv);
  entry.pendingDialogs.delete(dialogId);

  try {
    entry.client.writeRaw({
      type: "extension_ui_response",
      id: dialogId,
      ...(typeof autoAnswer.confirmed === "boolean"
        ? { confirmed: autoAnswer.confirmed }
        : { value: autoAnswer.value }),
    });
  } catch {
    return;
  }

  entry.emitter.emit("sse", {
    type: "extension_ui_resolved",
    id: dialogId,
    auto: true,
    summary: autoAnswer.summary,
  } satisfies PiEvent);
}

function armDialogAfkTimer(webId: string, dialogId: string, ev: PiEvent, broadcastUpdate = false): void {
  clearDialogAfkTimer(webId, dialogId, ev);
  const st = afkState();
  if (!st.settings.enabled || dialogAfkPaused.has(ev)) {
    if (broadcastUpdate) {
      managedMap().get(webId)?.emitter.emit("sse", {
        type: "extension_ui_afk",
        id: dialogId,
        autoConfirmAt: null,
      } satisfies PiEvent);
    }
    return;
  }

  const autoAnswer = buildAutoAnswerPayloadForDialog(ev as never);
  if (!autoAnswer) return;

  const seenAt = dialogSeenAt.get(ev) ?? Date.now();
  const baseAt = Math.max(seenAt, st.enabledAt || 0);
  const deadline = baseAt + st.settings.timeoutSec * 1000;
  const delayMs = Math.max(50, deadline - Date.now());
  dialogAutoConfirmAt.set(ev, deadline);

  const timer = setTimeout(() => {
    afkTimers().delete(afkTimerKey(webId, dialogId));
    executeAutoConfirmDialog(webId, dialogId, ev);
  }, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  afkTimers().set(afkTimerKey(webId, dialogId), timer);

  if (broadcastUpdate) {
    managedMap().get(webId)?.emitter.emit("sse", {
      type: "extension_ui_afk",
      id: dialogId,
      autoConfirmAt: deadline,
    } satisfies PiEvent);
  }
}

function rescheduleAllPendingDialogTimers(): void {
  for (const entry of managedMap().values()) {
    for (const [dialogId, ev] of entry.pendingDialogs) {
      armDialogAfkTimer(entry.webId, dialogId, ev, true);
    }
  }
}

function ensureAfkSettingsLoaded(): void {
  const st = afkState();
  if (st.loaded || st.loading) return;
  st.loading = getDb()
    .then((db) => {
      if (st.loaded) return;
      const persisted = readAskUserAfkSettings(db);
      st.settings = persisted;
      st.loaded = true;
      if (persisted.enabled) {
        st.enabledAt = Date.now();
        rescheduleAllPendingDialogTimers();
      }
    })
    .catch(() => {
      /* DB may be absent in unit-test sandboxes; keep defaults */
    })
    .finally(() => {
      st.loading = null;
    });
}

export function getRuntimeAskUserAfkSettings(): AskUserAfkSettings {
  return { ...afkState().settings };
}

export function syncAskUserAfkSettings(raw: AskUserAfkSettings): void {
  const next = sanitizeAskUserAfkSettings(raw);
  const st = afkState();
  const prevEnabled = st.settings.enabled;
  st.settings = next;
  st.loaded = true;
  if (!prevEnabled && next.enabled) {
    st.enabledAt = Date.now();
  }
  rescheduleAllPendingDialogTimers();
}

export function pauseDialogAfk(webId: string, dialogId: string): boolean {
  if (!webId || !dialogId) return false;
  const entry = managedMap().get(webId);
  const ev = entry?.pendingDialogs.get(dialogId);
  if (!ev) return false;
  dialogAfkPaused.add(ev);
  clearDialogAfkTimer(webId, dialogId, ev);
  entry?.emitter.emit("sse", {
    type: "extension_ui_afk",
    id: dialogId,
    autoConfirmAt: null,
  } satisfies PiEvent);
  return true;
}

function sessionScopeMap(): Map<string, SessionIdentityScope> {
  if (!globalThis.__pinionSessionScopes) globalThis.__pinionSessionScopes = new Map();
  return globalThis.__pinionSessionScopes;
}

/** Attach V4 PCB workorder scope (`moduleId` / `dispatchEpoch`) to a session before spawn. */
export function setSessionIdentityScope(webId: string, scope: SessionIdentityScope): void {
  const id = webId.trim();
  if (!id) return;
  const moduleId = scope.moduleId?.trim() || null;
  const reworkRefs = Array.isArray(scope.reworkRefs)
    ? scope.reworkRefs.map((s) => String(s ?? "").trim()).filter(Boolean)
    : [];
  const dispatchEpoch =
    typeof scope.dispatchEpoch === "number" &&
    Number.isFinite(scope.dispatchEpoch) &&
    scope.dispatchEpoch > 0
      ? Math.floor(scope.dispatchEpoch)
      : null;
  const targetPageUuid = scope.targetPageUuid?.trim() || null;
  const taskId = scope.taskId?.trim() || null;
  if (!moduleId && reworkRefs.length === 0 && dispatchEpoch == null && !targetPageUuid && !taskId) {
    sessionScopeMap().delete(id);
    return;
  }
  sessionScopeMap().set(id, {
    moduleId,
    ...(reworkRefs.length > 0 ? { reworkRefs } : {}),
    dispatchEpoch,
    ...(targetPageUuid ? { targetPageUuid } : {}),
    ...(taskId ? { taskId } : {}),
  });
}

export function getSessionIdentityScope(webId: string): SessionIdentityScope | null {
  const id = webId.trim();
  if (!id) return null;
  return sessionScopeMap().get(id) ?? null;
}

export function clearSessionIdentityScope(webId: string): void {
  const id = webId.trim();
  if (!id) return;
  sessionScopeMap().delete(id);
}

/** Broadcast a server-side synthesized event to SSE subscribers. */
export function broadcast(webId: string, ev: PiEvent): void {
  managedMap().get(webId)?.emitter.emit("sse", ev);
}

export function clearPendingDialog(webId: string, dialogId: string): void {
  if (!dialogId) return;
  const entry = managedMap().get(webId);
  const ev = entry?.pendingDialogs.get(dialogId);
  clearDialogAfkTimer(webId, dialogId, ev);
  entry?.pendingDialogs.delete(dialogId);
}

export function notifyDialogResolved(webId: string, dialogId: string): void {
  if (!webId || !dialogId) return;
  managedMap().get(webId)?.emitter.emit("sse", {
    type: "extension_ui_resolved",
    id: dialogId,
    auto: false,
  } satisfies PiEvent);
}

export function getPendingDialogs(webId: string): PiEvent[] {
  const entry = managedMap().get(webId);
  return entry ? Array.from(entry.pendingDialogs.values()) : [];
}

/**
 * Cancel all unanswered extension_ui_request dialogs for a session by sending
 * `{ cancelled: true }` back to pi stdin so `session.abort()` / `waitForIdle()`
 * can never deadlock on a pending `ask_user` / `editor` / `select` prompt.
 */
export function cancelAllPendingDialogs(webId: string): number {
  clearAllSessionAfkTimers(webId);
  const entry = managedMap().get(webId);
  if (!entry || entry.pendingDialogs.size === 0) return 0;
  const ids = Array.from(entry.pendingDialogs.keys());
  for (const ev of entry.pendingDialogs.values()) dialogAutoConfirmAt.delete(ev);
  entry.pendingDialogs.clear();
  if (entry.client?.alive) {
    for (const id of ids) {
      try {
        entry.client.writeRaw({ type: "extension_ui_response", id, cancelled: true });
      } catch {
        /* ignore write failure during abort */
      }
    }
  }
  return ids.length;
}

export function subscribe(webId: string, listener: (ev: PiEvent) => void): () => void {
  let entry = managedMap().get(webId);
  if (!entry) {
    // Create a lightweight placeholder emitter so SSE can attach before
    // the pi process is spawned (e.g. immediate navigation after create).
    const emitter = new Emitter();
    entry = {
      webId,
      client: null,
      cwd: "",
      emitter,
      detach: () => {},
      lastSeen: Date.now(),
      busy: false,
      lastActivity: Date.now(),
      startedAt: Date.now(),
      turnStartedAt: null,
      pendingDialogs: new Map(),
    };
    managedMap().set(webId, entry);
  }
  entry.emitter.on("sse", listener);
  entry.lastSeen = Date.now();
  // Replay any unanswered extension_ui_request dialogs so users switching into a
  // background subsession (or refreshing the tab) immediately see the decision card.
  if (entry.pendingDialogs.size > 0) {
    for (const dialogEv of entry.pendingDialogs.values()) {
      try {
        const deadline = dialogAutoConfirmAt.get(dialogEv);
        listener(deadline != null ? { ...dialogEv, afkDeadline: deadline } : dialogEv);
      } catch {
        /* ignore subscriber error */
      }
    }
  }
  return () => {
    entry?.emitter.off("sse", listener);
  };
}

function attachForwarding(webId: string, client: PiRpcClient): () => void {
  const onEvent = (raw: PiEvent) => {
    const entry = managedMap().get(webId);
    let ev = raw;
    if (entry) {
      entry.lastActivity = Date.now();
      if (ev.type === "agent_start" || ev.type === "compaction_start") entry.busy = true;
      if (ev.type === "agent_settled" || ev.type === "compaction_end") entry.busy = false;
      if (ev.type === "extension_ui_request") {
        const method = typeof ev.method === "string" ? ev.method : "";
        const dialogId = typeof ev.id === "string" ? ev.id : "";
        if (DIALOG_METHODS.has(method) && dialogId) {
          if (!dialogSeenAt.has(ev)) dialogSeenAt.set(ev, Date.now());
          entry.pendingDialogs.set(dialogId, ev);
          entry.busy = true; // Never idle-reap a session waiting for user decision
          ensureAfkSettingsLoaded();
          armDialogAfkTimer(webId, dialogId, ev, false);
          const deadline = dialogAutoConfirmAt.get(ev);
          if (deadline != null) {
            ev = { ...ev, afkDeadline: deadline };
          }
        }
      }
      if (ev.type === "agent_start" && entry.turnStartedAt == null) {
        // First start of the run wins: an auto-retry emits another
        // `agent_start`, but the whole turn is one user-visible wait.
        entry.turnStartedAt = Date.now();
      }
      if (ev.type === "agent_settled") {
        clearAllSessionAfkTimers(webId);
        entry.pendingDialogs.clear();
        const startedAt = entry.turnStartedAt;
        entry.turnStartedAt = null;
        if (startedAt != null) {
          const durationMs = Math.max(0, Date.now() - startedAt);
          // Tag the live event with the same number that gets persisted, so
          // an open tab and a later refresh can never disagree.
          ev = { ...ev, durationMs };
          persistTurnDuration(webId, durationMs);
        }
      }
    }
    managedMap().get(webId)?.emitter.emit("sse", ev);
    // Best-effort persistence: reconcile the message cache once the
    // agent fully settles (covers retries / queued continuations).
    if (ev.type === "agent_settled" || ev.type === "compaction_end") {
      void syncMessagesFromPi(webId).catch((err) =>
        console.error(`[pi] sync after ${String(ev.type)} failed`, err),
      );
    }
    if (ev.type === "agent_end" || ev.type === "turn_end") {
      touchSession(webId);
    }
  };
  const onExit = (info: unknown) => {
    clearAllSessionAfkTimers(webId);
    const entry = managedMap().get(webId);
    entry?.pendingDialogs.clear();
    void revokeAgentIdentity({ sessionId: webId });
    entry?.emitter.emit("sse", {
      type: "client_exit",
      info,
    } satisfies PiEvent);
  };
  client.on("event", onEvent);
  client.on("exit", onExit);
  return () => {
    client.off("event", onEvent);
    client.off("exit", onExit);
  };
}

function touchSession(webId: string) {
  void getDb()
    .then((db) =>
      db
        .update(sessionsTable)
        .set({ updatedAt: Date.now() })
        .where(eq(sessionsTable.id, webId))
        .run(),
    )
    .catch(() => {
      /* noop */
    });
}

/** Persist the completed turn's wall time (fire-and-forget, best effort). */
function persistTurnDuration(webId: string, durationMs: number): void {
  void getDb()
    .then((db) =>
      db
        .update(sessionsTable)
        .set({ lastTurnMs: durationMs })
        .where(eq(sessionsTable.id, webId))
        .run(),
    )
    .catch(() => {
      /* noop */
    });
}

/**
 * Return the live RPC client for a web session, spawning (or respawning)
 * the `pi --mode rpc` subprocess when needed.
 *
 * Concurrent callers (e.g. an SSE reconnect racing a REST call) share one
 * in-flight spawn so we never orphan duplicate pi processes.
 */
export function ensureClient(webId: string): Promise<PiRpcClient> {
  ensureSweeper();
  const existing = managedMap().get(webId);
  if (existing?.client?.alive) {
    existing.lastSeen = Date.now();
    existing.lastActivity = Date.now();
    return Promise.resolve(existing.client);
  }
  if (!globalThis.__pinionInflight) globalThis.__pinionInflight = new Map();
  const running = globalThis.__pinionInflight.get(webId);
  if (running) return running;
  const p = ensureClientInner(webId).finally(() => {
    if (globalThis.__pinionInflight?.get(webId) === p) globalThis.__pinionInflight.delete(webId);
  });
  globalThis.__pinionInflight.set(webId, p);
  return p;
}

async function ensureClientInner(webId: string): Promise<PiRpcClient> {
  const db = await getDb();
  const row = db.select().from(sessionsTable).where(eq(sessionsTable.id, webId)).get();
  if (!row) throw new Error("Session not found");

  const existing = managedMap().get(webId);
  if (existing?.client?.alive) {
    existing.lastSeen = Date.now();
    existing.lastActivity = Date.now();
    return existing.client;
  }
  existing?.detach?.();
  try {
    existing?.client?.dispose();
  } catch {
    /* noop */
  }

  if (!(await dirExists(row.cwd))) {
    throw new Error(`Working directory does not exist: ${row.cwd}`);
  }

  enforceProcessCap();

  const normalizedRole = normalizeAgentRole(row.agentRole);
  const scope = getSessionIdentityScope(webId);
  const moduleId = scope?.moduleId?.trim() || undefined;
  const reworkRefs =
    Array.isArray(scope?.reworkRefs) && scope.reworkRefs.length > 0 ? scope.reworkRefs : undefined;
  const dispatchEpoch =
    typeof scope?.dispatchEpoch === "number" &&
    Number.isFinite(scope.dispatchEpoch) &&
    scope.dispatchEpoch > 0
      ? Math.floor(scope.dispatchEpoch)
      : undefined;

  const identityReg = webId.trim()
    ? await registerAgentIdentity({
        sessionId: webId,
        role: normalizedRole,
        cwd: row.cwd,
        targetPage: row.targetPage ?? undefined,
        moduleId,
        reworkRefs,
        dispatchEpoch,
      })
    : { ok: false };

  const roleConfig = buildRoleSpawnConfig(row.agentRole, row.cwd, webId, row.targetPage, {
    identityToken: identityReg.ok ? identityReg.identityToken : null,
    moduleId: moduleId ?? null,
    reworkRefs: reworkRefs ?? null,
    dispatchEpoch: dispatchEpoch ?? null,
    targetPageUuid: scope?.targetPageUuid ?? null,
    taskId: scope?.taskId ?? null,
  });
  const childExtraEnv: Record<string, string> = { ...roleConfig.extraEnv };
  delete childExtraEnv.EDA_CONTROL_SECRET;

  // The bundled pdf_reader MCP entry ships a session-relative launcher path that only resolves from
  // release/agent/workspaces/<uuid>; sessions run in the user's project dir, so repair it before spawn.
  try {
    ensurePdfReaderMcpServer();
  } catch {
    /* non-fatal: a broken mcp.json must never block a session */
  }

  // Self-heal models.json (backfill compat.forceAdaptiveThinking / thinkingLevelMap and clear
  // accidental flat clobbers of built-in providers) so thinking-effort params reach the API.
  try {
    const piHome =
      process.env.PI_CODING_AGENT_DIR?.trim() ||
      process.env.EDA_PI_HOME?.trim() ||
      path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
    repairModelsJsonFileSync(piHome);
  } catch {
    /* non-fatal */
  }

  const client = PiRpcClient.spawn({
    cwd: row.cwd,
    sessionFile: row.piSessionFile,
    sessionDir: row.piSessionFile ? null : await projectSessionDir(row.cwd),
    name: row.name,
    provider: row.provider,
    model: row.modelId,
    thinkingLevel: row.thinkingLevel,
    extraCliArgs: roleConfig.extraCliArgs,
    extraEnv: childExtraEnv,
  });

  let emitter = existing?.emitter;
  if (!emitter) {
    emitter = new Emitter();
  }
  const detach = attachForwarding(webId, client);
  managedMap().set(webId, {
    webId,
    client,
    cwd: row.cwd,
    emitter,
    detach,
    lastSeen: Date.now(),
    busy: false,
    lastActivity: Date.now(),
    startedAt: Date.now(),
    turnStartedAt: null,
    pendingDialogs: new Map(),
  });

  // Verify the process is usable and capture pi-assigned ids.
  const state = (await client.send({ type: "get_state" })) as RpcResponse;
  if (!state.success) {
    const msg = `pi get_state failed: ${String(state.error ?? "unknown error")}`;
    throw new Error(msg);
  }
  const data = (state.data ?? {}) as Record<string, unknown>;
  const piSessionId =
    typeof data.sessionId === "string" ? data.sessionId : row.piSessionId;
  const piSessionFile =
    typeof data.sessionFile === "string" ? data.sessionFile : row.piSessionFile;
  const thinking =
    typeof data.thinkingLevel === "string" ? data.thinkingLevel : row.thinkingLevel;
  db.update(sessionsTable)
    .set({
      piSessionId,
      piSessionFile,
      thinkingLevel: thinking,
      updatedAt: Date.now(),
    })
    .where(eq(sessionsTable.id, webId))
    .run();

  // Backfill cached messages for a resumed session (uses the fresh client
  // directly to avoid re-entering ensureClient while spawning).
  if (row.piSessionFile) {
    void fetchAndPersist(client, webId).catch(() => {});
  }

  return client;
}

export function getLiveClient(webId: string): PiRpcClient | null {
  const entry = managedMap().get(webId);
  return entry?.client?.alive ? entry.client : null;
}

/**
 * Snapshot of every live pi subprocess, joined with its session row so the UI
 * can show which project/session each one serves. Includes the shared
 * server-side metadata process (no session) when it is running.
 */
export async function listRunningProcesses(): Promise<RunningProcessInfo[]> {
  const db = await getDb();
  const rows = db.select().from(sessionsTable).all();
  const byId = new Map(rows.map((r) => [r.id, r]));

  const out: RunningProcessInfo[] = [];
  for (const entry of managedMap().values()) {
    const client = entry.client;
    if (!client?.alive) continue;
    const row = byId.get(entry.webId);
    out.push({
      sessionId: entry.webId,
      kind: "session",
      name: row?.name ?? entry.webId,
      cwd: row?.cwd ?? entry.cwd,
      pid: client.pid,
      busy: entry.busy,
      startedAt: entry.startedAt,
      lastActivity: entry.lastActivity,
      pendingDialogs: Array.from(entry.pendingDialogs.entries()).map(([id, ev]) => {
        const autoConfirmAt = dialogAutoConfirmAt.get(ev) ?? null;
        return {
          id,
          method: typeof ev.method === "string" ? ev.method : "",
          title: dialogTitle(ev).slice(0, 160),
          since: dialogSeenAt.get(ev) ?? entry.lastActivity,
          ...(autoConfirmAt != null ? { autoConfirmAt } : {}),
        };
      }),
    });
  }

  const global = globalThis.__pinionGlobalClient;
  if (global?.alive) {
    const startedAt = globalThis.__pinionGlobalStartedAt ?? Date.now();
    out.push({
      sessionId: null,
      kind: "server",
      name: "Server metadata",
      cwd: global.cwd,
      pid: global.pid,
      busy: false,
      startedAt,
      lastActivity: startedAt,
    });
  }

  return out.sort((a, b) => b.lastActivity - a.lastActivity);
}

/**
 * Stop a pi subprocess on user request. `sessionId = null` targets the shared
 * server metadata process. SIGTERM by default (pi exits gracefully); `force`
 * escalates to SIGKILL.
 *
 * Unlike `destroyClient`, the managed entry and its SSE subscribers survive, so
 * the next prompt respawns transparently — the same contract as idle reaping.
 * Returns false when nothing was running.
 */
export function stopProcess(
  sessionId: string | null,
  opts: { force?: boolean; reason?: string } = {},
): boolean {
  const signal = opts.force ? "SIGKILL" : "SIGTERM";

  if (sessionId === null) {
    const client = globalThis.__pinionGlobalClient;
    if (!client?.alive) return false;
    globalThis.__pinionGlobalDetach?.();
    globalThis.__pinionGlobalDetach = undefined;
    globalThis.__pinionGlobalClient = undefined;
    globalThis.__pinionGlobalStartedAt = undefined;
    try {
      client.dispose(signal);
    } catch {
      /* noop */
    }
    return true;
  }

  const entry = managedMap().get(sessionId);
  if (!entry?.client?.alive) return false;
  entry.detach?.();
  try {
    entry.client.dispose(signal);
  } catch {
    /* noop */
  }
  clearAllSessionAfkTimers(sessionId);
  entry.client = null;
  entry.busy = false;
  entry.turnStartedAt = null;
  entry.pendingDialogs.clear();
  entry.detach = () => {};
  void revokeAgentIdentity({ sessionId });
  entry.emitter.emit("sse", {
    type: "client_exit",
    reason: opts.reason ?? (opts.force ? "killed" : "stopped"),
    signal,
  });
  console.log(`[pi] stopped (${signal}) process for session ${sessionId}`);
  return true;
}

/** Process limits shown in the UI (same source the reaper/cap use). */
export function processLimits(): ProcessLimits {
  return { maxProcesses: piMaxProcesses(), idleTimeoutMs: piIdleTimeoutMs() };
}

/**
 * Reap pi processes idle longer than PI_IDLE_TIMEOUT_MS (0 = disabled).
 * Busy (streaming/compacting) sessions are always spared. Entries and SSE
 * subscribers survive — the next use respawns transparently. Returns the
 * reaped web session ids.
 */
export function sweepIdleClients(now: number = Date.now()): string[] {
  const timeout = piIdleTimeoutMs();
  if (!(timeout > 0)) return [];
  const reaped: string[] = [];
  for (const entry of managedMap().values()) {
    if (!entry.client?.alive || entry.busy) continue;
    if (now - entry.lastActivity >= timeout) {
      reapEntry(entry, "idle");
      reaped.push(entry.webId);
    }
  }
  return reaped;
}

/** Evict LRU idle processes when over PI_MAX_PI_PROCESSES (0 = unlimited). */
function enforceProcessCap(): void {
  const max = piMaxProcesses();
  if (!(max > 0)) return;
  const alive = [...managedMap().values()].filter((e) => e.client?.alive);
  if (alive.length < max) return;
  const idle = alive
    .filter((e) => !e.busy)
    .sort((a, b) => a.lastActivity - b.lastActivity);
  let over = alive.length - max + 1; // +1 for the spawn about to happen
  for (const entry of idle) {
    if (over <= 0) break;
    reapEntry(entry, "cap");
    over--;
  }
}

function reapEntry(entry: ManagedEntry, reason: "idle" | "cap"): void {
  clearAllSessionAfkTimers(entry.webId);
  try {
    entry.detach();
  } catch {
    /* noop */
  }
  try {
    entry.client?.dispose();
  } catch {
    /* noop */
  }
  entry.client = null;
  entry.busy = false;
  entry.turnStartedAt = null;
  entry.pendingDialogs.clear();
  entry.detach = () => {};
  void revokeAgentIdentity({ sessionId: entry.webId });
  console.log(`[pi] reaped ${reason} process for session ${entry.webId}`);
}

function ensureSweeper(): void {
  if (globalThis.__pinionSweeperStarted) return;
  globalThis.__pinionSweeperStarted = true;
  const t = setInterval(() => {
    try {
      const reaped = sweepIdleClients();
      if (reaped.length) console.log(`[pi] idle sweep reaped ${reaped.length} process(es)`);
    } catch (err) {
      console.error("[pi] idle sweep failed", err);
    }
  }, 60_000);
  (t as unknown as { unref?: () => void }).unref?.();
}

export function destroyClient(webId: string): void {
  clearSessionIdentityScope(webId);
  clearAllSessionAfkTimers(webId);
  const entry = managedMap().get(webId);
  if (!entry) return;
  // Keep the SSE emitter alive briefly so the UI can observe client_exit.
  entry.detach?.();
  try {
    entry.client?.dispose();
  } catch {
    /* noop */
  }
  void revokeAgentIdentity({ sessionId: webId });
  entry.emitter.emit("sse", { type: "client_exit", reason: "disposed" });
  managedMap().delete(webId);
}

/** Shared client (server cwd) used for metadata like model listings. */
export async function ensureGlobalClient(): Promise<PiRpcClient> {
  const cur = globalThis.__pinionGlobalClient;
  if (cur && cur.alive) return cur;
  try {
    globalThis.__pinionGlobalDetach?.();
  } catch {
    /* noop */
  }
  try {
    cur?.dispose();
  } catch {
    /* noop */
  }
  const cwd = process.env.PI_DEFAULT_CWD?.trim() || process.cwd();
  const client = PiRpcClient.spawn({ cwd, extraCliArgs: ["--no-session"] });
  globalThis.__pinionGlobalClient = client;
  globalThis.__pinionGlobalStartedAt = Date.now();
  const detach = () => {
    client.removeAllListeners();
  };
  globalThis.__pinionGlobalDetach = detach;
  await client.send({ type: "get_state" });
  return client;
}

/** Pull pi's authoritative messages via a known client and mirror into sqlite. */
export async function fetchAndPersist(client: PiRpcClient, webId: string): Promise<AgentMessage[]> {
  const res = await client.send({ type: "get_messages" });
  if (!res.success) throw new Error(String(res.error ?? "get_messages failed"));
  const list = ((res.data as { messages?: unknown })?.messages ?? []) as AgentMessage[];
  await persistMessages(webId, list);
  return list;
}

export async function syncMessagesFromPi(webId: string): Promise<AgentMessage[]> {
  const client = await ensureClient(webId);
  return fetchAndPersist(client, webId);
}

interface PersistedMessageEntry {
  id: number;
  role: string;
  timestamp: number;
  rawBytes: number;
  hash: bigint;
}

/**
 * Per-DB in-memory fingerprint of cached message rows so incremental syncs
 * (`persistMessages` on `agent_settled` / mid-turn refresh) skip unchanged
 * prefixes and append only new tail rows instead of rewriting megabytes of
 * historical base64 images. Keyed on the DB instance via WeakMap so tests
 * calling `freshDb()` start with a clean cache automatically.
 */
const persistedCacheByDb = new WeakMap<object, Map<string, PersistedMessageEntry[]>>();

function persistedCacheFor(db: object): Map<string, PersistedMessageEntry[]> {
  let map = persistedCacheByDb.get(db);
  if (!map) {
    map = new Map();
    persistedCacheByDb.set(db, map);
  }
  return map;
}

export async function persistMessages(webId: string, list: AgentMessage[]): Promise<void> {
  const db = await getDb();
  const cacheMap = persistedCacheFor(db);
  const now = Date.now();

  const prepared = list.map((m) => {
    const role =
      typeof (m as { role?: unknown }).role === "string"
        ? String((m as { role?: unknown }).role)
        : "unknown";
    const hasTs = typeof (m as { timestamp?: unknown }).timestamp === "number";
    const ts = hasTs ? Number((m as { timestamp?: unknown }).timestamp) : now;
    // Structured clamping instead of a raw slice: a cut row is unparseable
    // and used to vanish from the transcript (see message-cache.ts).
    const { json: rawJson } = serializeMessageForCache(m);
    const rawBytes = Buffer.byteLength(rawJson, "utf8");
    const hash = BigInt(Bun.hash(rawJson));
    return { role, ts, hasTs, rawJson, rawBytes, hash };
  });

  db.transaction((tx) => {
    const existing = tx
      .select({
        id: messagesTable.id,
        role: messagesTable.role,
        timestamp: messagesTable.timestamp,
        rawBytes: sql<number>`length(CAST(${messagesTable.rawJson} AS BLOB))`,
      })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, webId))
      .orderBy(asc(messagesTable.id))
      .all();

    if (prepared.length === 0) {
      if (existing.length > 0) {
        tx.delete(messagesTable).where(eq(messagesTable.sessionId, webId)).run();
      }
      cacheMap.delete(webId);
      tx.update(sessionsTable)
        .set({ updatedAt: now })
        .where(eq(sessionsTable.id, webId))
        .run();
      return;
    }

    let cached = cacheMap.get(webId);
    const cacheValid =
      cached != null &&
      cached.length === existing.length &&
      existing.every(
        (row, i) =>
          row.id === cached![i]!.id &&
          row.role === cached![i]!.role &&
          row.timestamp === cached![i]!.timestamp &&
          row.rawBytes === cached![i]!.rawBytes,
      );

    if (!cacheValid) {
      const minLen = Math.min(existing.length, prepared.length);
      let metaPrefix = 0;
      while (metaPrefix < minLen) {
        const row = existing[metaPrefix]!;
        const item = prepared[metaPrefix]!;
        if (
          row.role === item.role &&
          row.rawBytes === item.rawBytes &&
          (!item.hasTs || row.timestamp === item.ts)
        ) {
          metaPrefix++;
        } else {
          break;
        }
      }

      if (metaPrefix > 0) {
        const rawRows = tx
          .select({
            id: messagesTable.id,
            role: messagesTable.role,
            timestamp: messagesTable.timestamp,
            rawJson: messagesTable.rawJson,
          })
          .from(messagesTable)
          .where(
            and(
              eq(messagesTable.sessionId, webId),
              lte(messagesTable.id, existing[metaPrefix - 1]!.id),
            ),
          )
          .orderBy(asc(messagesTable.id))
          .all();
        cached = rawRows.map((r) => ({
          id: r.id,
          role: r.role,
          timestamp: r.timestamp,
          rawBytes: Buffer.byteLength(r.rawJson, "utf8"),
          hash: BigInt(Bun.hash(r.rawJson)),
        }));
      } else {
        cached = [];
      }
    }

    const maxCompare = Math.min(cached!.length, prepared.length);
    let matchLen = 0;
    while (matchLen < maxCompare) {
      const prev = cached![matchLen]!;
      const next = prepared[matchLen]!;
      if (
        prev.role === next.role &&
        prev.rawBytes === next.rawBytes &&
        prev.hash === next.hash &&
        (!next.hasTs || prev.timestamp === next.ts)
      ) {
        matchLen++;
      } else {
        break;
      }
    }

    // Identical transcript already persisted — skip all writes.
    if (matchLen === existing.length && matchLen === prepared.length) {
      cacheMap.set(webId, cached!);
      return;
    }

    if (matchLen === 0) {
      if (existing.length > 0) {
        tx.delete(messagesTable).where(eq(messagesTable.sessionId, webId)).run();
      }
    } else if (matchLen < existing.length) {
      const lastKeptId = existing[matchLen - 1]!.id;
      tx.delete(messagesTable)
        .where(and(eq(messagesTable.sessionId, webId), gt(messagesTable.id, lastKeptId)))
        .run();
    }

    const nextCache: PersistedMessageEntry[] = cached!.slice(0, matchLen);

    for (let i = matchLen; i < prepared.length; i++) {
      const item = prepared[i]!;
      // `content_json` is unused on read; avoid double-clamping/serializing every
      // message content block on top of `raw_json`.
      const inserted = tx
        .insert(messagesTable)
        .values({
          sessionId: webId,
          role: item.role,
          contentJson: "[]",
          rawJson: item.rawJson,
          timestamp: item.ts,
        })
        .returning({ id: messagesTable.id })
        .get();
      nextCache.push({
        id: inserted.id,
        role: item.role,
        timestamp: item.ts,
        rawBytes: item.rawBytes,
        hash: item.hash,
      });
    }

    cacheMap.set(webId, nextCache);
    tx.update(sessionsTable)
      .set({ updatedAt: now })
      .where(eq(sessionsTable.id, webId))
      .run();
  });
}

export async function readCachedMessages(webId: string): Promise<AgentMessage[]> {
  const db = await getDb();
  const rows = db
    .select()
    .from(messagesTable)
    .where(eq(messagesTable.sessionId, webId))
    .orderBy(asc(messagesTable.id))
    .all();
  const out: AgentMessage[] = [];
  for (const r of rows) {
    try {
      out.push(JSON.parse(r.rawJson) as AgentMessage);
    } catch {
      // Rows the old 500 KB slice cut mid-JSON: keep the tool call visible.
      const recovered = recoverTruncatedRow(r);
      if (recovered) out.push(recovered as unknown as AgentMessage);
    }
  }
  return out;
}
