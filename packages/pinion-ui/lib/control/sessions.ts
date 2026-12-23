/**
 * SessionService — CRUD, reads, prompt/runtime, subscriptions and files.
 *
 * Composes the runtime ops (`runtime.ts`), the raw/projected subscriptions
 * (`subscribe.ts`) and the file service (`files.ts`). Read paths use
 * `host.getLive` only and **never** `ensure`: opening an old session must not
 * spawn pi.
 */

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  messages as messagesTable,
  sessions as sessionsTable,
} from "@/lib/db/schema";
import { deferMessageImages, safeImageMimeType } from "@/lib/deferred-images";
import { dirExists } from "@/lib/files";
import { defaultCwd } from "@/lib/pi/env";
import { normalizeAgentRole } from "@/lib/pi/roles";
import type { PiEvent } from "@/lib/pi/types";
import { resolveSessionModelForRole } from "./agentRoleModels";
import { ControlError } from "./errors";
import type { FileService } from "./files";
import type { ControlDeps } from "./plane";
import { createRuntimeOps, type RuntimeOps } from "./runtime";
import { createSubscribe, createSubscribeRaw } from "./subscribe";
import type {
  AgentMessage,
  CallContext,
  CreateSessionInput,
  SessionDetail,
  SessionEvent,
  SessionListItem,
  SessionMessagesSnapshot,
  SessionRecord,
  SessionStatsSnapshot,
  Unsubscribe,
} from "./types";
import {
  UI_CTX,
  inferSessionDomain,
  messagePreview,
  normalizeDesignDomain,
  normalizePcbRole,
} from "./types";

export interface SessionReadOptions {
  deferImages?: boolean;
}

export interface SessionMessageImage {
  bytes: Uint8Array;
  mimeType: string;
}

export interface SessionService extends RuntimeOps {
  list(): Promise<{ sessions: SessionListItem[] }>;
  create(
    input: CreateSessionInput,
    ctx?: CallContext,
  ): Promise<{ session: SessionRecord }>;
  get(id: string, opts?: SessionReadOptions): Promise<SessionDetail>;
  rename(
    id: string,
    name: string,
    ctx?: CallContext,
  ): Promise<{ session: SessionRecord }>;
  delete(id: string, ctx?: CallContext): Promise<{ deleted: string }>;
  getMessages(id: string, opts?: SessionReadOptions): Promise<SessionMessagesSnapshot>;
  getMessageImage(
    id: string,
    msgIndex: number,
    blockIndex: number,
    expectedTs?: number,
  ): Promise<SessionMessageImage>;
  getStats(id: string): Promise<SessionStatsSnapshot>;
  /** In-process projected events. Does not spawn; each subscriber owns a projector. */
  subscribe(id: string, listener: (ev: SessionEvent) => void): Unsubscribe;
  /**
   * `@internal` raw PiEvent fan-out. Does not project, does not spawn.
   * The HTTP SSE adapter is the only production caller.
   */
  subscribeRaw(id: string, listener: (ev: PiEvent) => void): Unsubscribe;
  files: FileService;
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Max chars read from a single latest message row when building sidebar previews. */
const PREVIEW_SNIPPET_CHARS = 8_192;
const SQLITE_IN_CHUNK = 400;

/**
 * Decode a JSON string literal starting at `quotePos` (pointing at `"`),
 * stopping once `maxChars` decoded characters are collected or the string closes.
 */
function readJsonStringAt(src: string, quotePos: number, maxChars: number): string | null {
  if (src[quotePos] !== '"') return null;
  let out = "";
  let i = quotePos + 1;
  while (i < src.length && out.length < maxChars) {
    const ch = src[i]!;
    if (ch === '"') return out;
    if (ch === "\\") {
      if (i + 1 >= src.length) break;
      const esc = src[i + 1]!;
      switch (esc) {
        case '"':
        case "\\":
        case "/":
          out += esc;
          i += 2;
          break;
        case "b":
          out += "\b";
          i += 2;
          break;
        case "f":
          out += "\f";
          i += 2;
          break;
        case "n":
          out += "\n";
          i += 2;
          break;
        case "r":
          out += "\r";
          i += 2;
          break;
        case "t":
          out += "\t";
          i += 2;
          break;
        case "u": {
          const hex = src.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 6;
          } else {
            return out;
          }
          break;
        }
        default:
          out += esc;
          i += 2;
          break;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function findJsonStringField(src: string, field: string, maxChars: number, from = 0): string | null {
  const rx = new RegExp(`"${field}"\\s*:\\s*"`, "g");
  rx.lastIndex = from;
  const m = rx.exec(src);
  if (!m) return null;
  return readJsonStringAt(src, m.index + m[0].length - 1, maxChars);
}

/**
 * Fast bounded preview extraction for huge (> 64 KB) valid JSON rows (typically
 * tool results carrying multi-MB base64 PNGs) without pulling or JSON-parsing
 * the entire blob into memory.
 */
function extractPreviewFromLargeSnippet(
  role: string,
  snippet: string,
  tailChar: string,
  max = 140,
): string | null {
  // Reject truncated / corrupt JSON rows (mirrors JSON.parse failure behavior).
  if (tailChar.trim() !== "}") return null;
  const trimLimit = max + 64;

  if (role === "assistant") {
    const textIdx = snippet.search(/"type"\s*:\s*"text"/);
    if (textIdx >= 0) {
      const t = findJsonStringField(snippet, "text", trimLimit, textIdx)?.trim();
      if (t) return t.slice(0, max);
    }
    const toolNames: string[] = [];
    const tcRx = /"type"\s*:\s*"toolCall"/g;
    let tm: RegExpExecArray | null;
    while ((tm = tcRx.exec(snippet)) !== null && toolNames.length < 8) {
      const name = findJsonStringField(snippet, "name", 64, tm.index);
      if (name) toolNames.push(name);
    }
    if (toolNames.length > 0) return `Used ${toolNames.join(", ")}`.slice(0, max);
    const thinkIdx = snippet.search(/"type"\s*:\s*"thinking"/);
    if (thinkIdx >= 0) {
      const th = findJsonStringField(snippet, "thinking", trimLimit, thinkIdx)?.trim();
      if (th) return th.slice(0, max);
    }
    return null;
  }

  if (role === "bashExecution") {
    const out = findJsonStringField(snippet, "output", trimLimit)?.trim().replace(/\s+/g, " ");
    return out ? out.slice(0, max) : null;
  }

  if (role === "user") {
    const contentMatch = /"content"\s*:\s*"/.exec(snippet);
    if (contentMatch) {
      const raw = readJsonStringAt(snippet, contentMatch.index + contentMatch[0].length - 1, trimLimit);
      const t = raw?.trim().replace(/\s+/g, " ");
      if (t) return t.slice(0, max);
    }
    const textIdx = snippet.search(/"type"\s*:\s*"text"/);
    if (textIdx >= 0) {
      const t = findJsonStringField(snippet, "text", trimLimit, textIdx)?.trim().replace(/\s+/g, " ");
      if (t) return t.slice(0, max);
    }
    if (/"type"\s*:\s*"image"/.test(snippet)) return "[image]";
    return null;
  }

  // toolResult or other roles: extract first text block if present.
  const textIdx = snippet.search(/"type"\s*:\s*"text"/);
  if (textIdx >= 0) {
    const t = findJsonStringField(snippet, "text", trimLimit, textIdx)?.trim().replace(/\s+/g, " ");
    if (t) return t.slice(0, max);
  }
  return null;
}

function previewFromRow(row: {
  role: string;
  snippet: string;
  tailChar: string;
}): string | null {
  if (row.snippet.length < PREVIEW_SNIPPET_CHARS) {
    try {
      const text = messagePreview(JSON.parse(row.snippet) as AgentMessage, 140).trim();
      return text && text !== "…" ? text : null;
    } catch {
      return null;
    }
  }
  // Exactly PREVIEW_SNIPPET_CHARS: might still be a complete JSON object, or a
  // multi-MB row truncated at the snippet boundary. Try JSON.parse only if it
  // closes cleanly, else extract from the bounded snippet without full blob I/O.
  if (row.snippet.endsWith("}")) {
    try {
      const text = messagePreview(JSON.parse(row.snippet) as AgentMessage, 140).trim();
      return text && text !== "…" ? text : null;
    } catch {
      /* fall through to large-snippet extractor */
    }
  }
  const text = extractPreviewFromLargeSnippet(row.role, row.snippet, row.tailChar, 140)?.trim();
  return text && text !== "…" ? text : null;
}

function extractImageFromMessage(
  msg: AgentMessage | null | undefined,
  blockIndex: number,
): SessionMessageImage | null {
  if (!msg || typeof msg !== "object") return null;
  const content = (msg as { content?: unknown }).content;
  if (!Array.isArray(content) || blockIndex < 0 || blockIndex >= content.length) return null;
  const blk = content[blockIndex] as Record<string, unknown> | null | undefined;
  if (!blk || typeof blk !== "object" || blk.type !== "image") return null;
  if (typeof blk.data !== "string" || blk.data.length === 0) return null;
  const bytes = new Uint8Array(Buffer.from(blk.data, "base64"));
  if (bytes.byteLength === 0) return null;
  return {
    bytes,
    mimeType: safeImageMimeType(blk.mimeType),
  };
}

export function createSessionService(
  deps: ControlDeps,
  files: FileService,
): SessionService {
  const runtime = createRuntimeOps(deps);
  const subscribe = createSubscribe(deps.host);
  const subscribeRaw = createSubscribeRaw(deps.host);

  return {
    ...runtime,
    files,

    async list() {
      const db = await deps.db();
      const rows = db
        .select()
        .from(sessionsTable)
        .orderBy(desc(sessionsTable.updatedAt))
        .all();
      if (rows.length === 0) return { sessions: [] };

      // Single covering-index scan on `messages_session_idx(session_id, id)` for
      // counts + newest row ids, avoiding N+1 queries and avoiding scanning
      // megabytes of `raw_json` table pages.
      const statsBySession = new Map<string, { total: number; lastId: number | null }>();
      const lastIds: number[] = [];
      try {
        const agg = db
          .select({
            sessionId: messagesTable.sessionId,
            total: sql<number>`count(*)`,
            lastId: sql<number | null>`max(${messagesTable.id})`,
          })
          .from(messagesTable)
          .groupBy(messagesTable.sessionId)
          .all();
        for (const a of agg) {
          statsBySession.set(a.sessionId, { total: a.total, lastId: a.lastId });
          if (typeof a.lastId === "number") lastIds.push(a.lastId);
        }
      } catch {
        /* ignore */
      }

      // Batch-fetch bounded snippets of only the newest row per session.
      const previewBySession = new Map<string, string | null>();
      if (lastIds.length > 0) {
        try {
          for (let i = 0; i < lastIds.length; i += SQLITE_IN_CHUNK) {
            const chunk = lastIds.slice(i, i + SQLITE_IN_CHUNK);
            const newestRows = db
              .select({
                sessionId: messagesTable.sessionId,
                role: messagesTable.role,
                snippet: sql<string>`substr(${messagesTable.rawJson}, 1, ${PREVIEW_SNIPPET_CHARS})`,
                // BLOB-cast avoids SQLite's full UTF-8 scan over multi-MB overflow chains.
                tailChar: sql<string>`CAST(substr(CAST(${messagesTable.rawJson} AS BLOB), -1, 1) AS TEXT)`,
              })
              .from(messagesTable)
              .where(inArray(messagesTable.id, chunk))
              .all();
            for (const nr of newestRows) {
              previewBySession.set(nr.sessionId, previewFromRow(nr));
            }
          }
        } catch {
          /* ignore */
        }
      }

      const data: SessionListItem[] = rows.map((s) => ({
        ...s,
        preview: previewBySession.get(s.id) ?? null,
        messageCount: statsBySession.get(s.id)?.total ?? 0,
      }));
      return { sessions: data };
    },

    async create(input, _ctx = UI_CTX) {
      const rawCwd = (input.cwd?.trim() || defaultCwd()).trim();
      const cwd = rawCwd.replace(/\\/g, "/").replace(/\/+$/, "") || rawCwd;
      if (!(await dirExists(cwd))) {
        throw new ControlError(
          "bad_request",
          `Working directory does not exist: ${cwd}`,
          { status: 400 },
        );
      }
      const db = await deps.db();
      const now = deps.now();
      const id = nanoid(12);
      const name = input.name?.trim() || "New session";
      const parentSessionId = input.parentSessionId?.trim() || null;
      const parentRow = parentSessionId
        ? db
            .select({
              designDomain: sessionsTable.designDomain,
              agentRole: sessionsTable.agentRole,
            })
            .from(sessionsTable)
            .where(eq(sessionsTable.id, parentSessionId))
            .get()
        : undefined;
      const rawRole = input.agentRole?.trim().toLowerCase() || "";
      const parsedPcbRole = normalizePcbRole(rawRole);
      const designDomain =
        normalizeDesignDomain(input.designDomain) ??
        (parentRow ? inferSessionDomain(parentRow) : null) ??
        (parsedPcbRole ? "pcb" : "sch");
      const storedRole =
        designDomain === "pcb"
          ? parsedPcbRole ??
            (rawRole === "general" || rawRole === "audit"
              ? rawRole
              : parentSessionId
                ? "pcb_layout"
                : "pcb_floorplan")
          : normalizeAgentRole(rawRole || (parentSessionId ? "selection" : "orchestrator"));
      const runtimeRole = normalizeAgentRole(storedRole);
      const targetPage = input.targetPage?.trim() || null;
      const resolvedModel = resolveSessionModelForRole(
        db,
        runtimeRole,
        {
          provider: input.provider,
          model: input.model,
          thinkingLevel: input.thinkingLevel,
        },
        parentSessionId,
      );
      db.insert(sessionsTable)
        .values({
          id,
          name,
          cwd,
          parentSessionId,
          designDomain,
          agentRole: storedRole,
          targetPage,
          provider: resolvedModel.provider,
          modelId: resolvedModel.modelId,
          thinkingLevel: resolvedModel.thinkingLevel,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      // Lazy spawn: no pi process boots here. It starts on first real use
      // (composer focus → POST /start).
      const row = db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .get();
      return { session: row! };
    },

    async get(id, opts) {
      const db = await deps.db();
      const row = db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .get();
      if (!row) {
        throw new ControlError("not_found", "Session not found", { status: 404 });
      }

      let state: SessionDetail["state"] = null;
      let stats: SessionDetail["stats"] = null;
      let msgList: AgentMessage[] | null = null;
      let liveError: string | null = null;
      const live = deps.host.getLive(id);

      if (live) {
        try {
          const [stateRes, statsRes] = await Promise.all([
            live.getState(),
            live.getSessionStats(),
          ]);
          if (stateRes.success) {
            state = stateRes.data as SessionDetail["state"];
            const d = (stateRes.data ?? {}) as Record<string, unknown>;
            db.update(sessionsTable)
              .set({
                piSessionId:
                  typeof d.sessionId === "string" ? d.sessionId : row.piSessionId,
                piSessionFile:
                  typeof d.sessionFile === "string" ? d.sessionFile : row.piSessionFile,
                thinkingLevel:
                  typeof d.thinkingLevel === "string"
                    ? d.thinkingLevel
                    : row.thinkingLevel,
                updatedAt: deps.now(),
              })
              .where(eq(sessionsTable.id, id))
              .run();
          }
          if (statsRes.success) stats = statsRes.data as SessionDetail["stats"];
          msgList = await deps.host.syncIfLive(id);
        } catch (err) {
          liveError = toMessage(err);
        }
      }
      if (msgList == null) msgList = await deps.host.readCachedMessages(id);
      const isLive = live != null && liveError == null;

      const fresh = db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .get();
      const finalMessages = opts?.deferImages ? deferMessageImages(id, msgList) : msgList;
      return {
        session: fresh!,
        state,
        stats,
        messages: finalMessages,
        liveError,
        live: isLive,
      };
    },

    async rename(id, name, _ctx = UI_CTX) {
      const db = await deps.db();
      const row = db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .get();
      if (!row) {
        throw new ControlError("not_found", "Session not found", { status: 404 });
      }
      const trimmed = name?.trim();
      if (!trimmed) {
        throw new ControlError("bad_request", "Name is required", { status: 400 });
      }
      // Renaming is pure metadata — mirror it into a running pi process when
      // one exists, but never spawn one just to sync a name.
      const live = deps.host.getLive(id);
      if (live) {
        try {
          await live.setSessionName(trimmed);
        } catch {
          /* best effort — pi name sync is non-critical */
        }
      }
      db.update(sessionsTable)
        .set({ name: trimmed, updatedAt: deps.now() })
        .where(eq(sessionsTable.id, id))
        .run();
      const fresh = db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .get();
      return { session: fresh! };
    },

    async delete(id, _ctx = UI_CTX) {
      const db = await deps.db();
      deps.host.destroy(id);
      db.delete(sessionsTable).where(eq(sessionsTable.id, id)).run();
      return { deleted: id };
    },

    async getMessages(id, opts) {
      const transform = (list: AgentMessage[]) =>
        opts?.deferImages ? deferMessageImages(id, list) : list;
      const live = deps.host.getLive(id);
      if (live) {
        try {
          return {
            messages: transform((await deps.host.syncIfLive(id)) ?? []),
            live: true,
          };
        } catch (err) {
          try {
            return {
              messages: transform(await deps.host.readCachedMessages(id)),
              live: false,
              liveError: toMessage(err),
            };
          } catch (err2) {
            throw new ControlError("internal", toMessage(err2), { status: 500 });
          }
        }
      }
      return { messages: transform(await deps.host.readCachedMessages(id)), live: false };
    },

    async getMessageImage(id, msgIndex, blockIndex, expectedTs) {
      if (
        !Number.isInteger(msgIndex) ||
        msgIndex < 0 ||
        !Number.isInteger(blockIndex) ||
        blockIndex < 0
      ) {
        throw new ControlError("bad_request", "Invalid image coordinates", { status: 400 });
      }
      const db = await deps.db();
      const exists = db
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .get();
      if (!exists) {
        throw new ControlError("not_found", "Session not found", { status: 404 });
      }

      // Fast path: read only the single target message row via OFFSET without
      // deserializing the entire session transcript.
      const row = db
        .select({ rawJson: messagesTable.rawJson, timestamp: messagesTable.timestamp })
        .from(messagesTable)
        .where(eq(messagesTable.sessionId, id))
        .orderBy(asc(messagesTable.id))
        .limit(1)
        .offset(msgIndex)
        .get();

      if (row && (expectedTs == null || row.timestamp === expectedTs)) {
        try {
          const img = extractImageFromMessage(JSON.parse(row.rawJson) as AgentMessage, blockIndex);
          if (img) return img;
        } catch {
          /* fall through */
        }
      }

      // Timestamp fallback in case message indices shifted (e.g. compaction/rewind).
      if (typeof expectedTs === "number" && Number.isFinite(expectedTs)) {
        const tsRows = db
          .select({ rawJson: messagesTable.rawJson })
          .from(messagesTable)
          .where(and(eq(messagesTable.sessionId, id), eq(messagesTable.timestamp, expectedTs)))
          .orderBy(asc(messagesTable.id))
          .all();
        for (const r of tsRows) {
          try {
            const img = extractImageFromMessage(JSON.parse(r.rawJson) as AgentMessage, blockIndex);
            if (img) return img;
          } catch {
            /* continue */
          }
        }
      }

      // Live fallback if the newest message is in memory on a running pi process.
      const live = deps.host.getLive(id);
      if (live) {
        try {
          const synced = (await deps.host.syncIfLive(id)) ?? [];
          const byIdx = extractImageFromMessage(synced[msgIndex], blockIndex);
          if (byIdx) return byIdx;
          if (typeof expectedTs === "number" && Number.isFinite(expectedTs)) {
            for (const m of synced) {
              if ((m as { timestamp?: unknown }).timestamp === expectedTs) {
                const byTs = extractImageFromMessage(m, blockIndex);
                if (byTs) return byTs;
              }
            }
          }
        } catch {
          /* ignore */
        }
      }

      throw new ControlError("not_found", "Message image not found", { status: 404 });
    },

    async getStats(id) {
      const live = deps.host.getLive(id);
      if (!live) return { state: null, stats: null, live: false };

      const [stateRes, statsRes] = await Promise.all([
        live.getState(),
        live.getSessionStats(),
      ]);
      return {
        state: stateRes.success ? (stateRes.data as SessionStatsSnapshot["state"]) : null,
        stats: statsRes.success ? (statsRes.data as SessionStatsSnapshot["stats"]) : null,
        live: true,
        stateError: stateRes.success ? null : String(stateRes.error ?? "get_state failed"),
        statsError: statsRes.success ? null : String(statsRes.error ?? "stats failed"),
      };
    },

    subscribe,
    subscribeRaw,
  };
}
