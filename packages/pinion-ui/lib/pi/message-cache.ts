/**
 * Cache-safe serialization of pi messages.
 *
 * The sqlite message cache mirrors pi's own JSONL session file, which stays the
 * source of truth, so every cached row must remain parseable. The old
 * `JSON.stringify(m).slice(0, 500_000)` cut large tool results mid-JSON;
 * `readCachedMessages` then skipped the unparseable row, so a rendered
 * schematic (≈1 MB of base64 image) never appeared in the transcript.
 *
 * Policy: keep image payloads, clamp long text with a marker, drop images when
 * one message is still over the cap, and always return valid JSON.
 */
import { MESSAGE_TRUNCATED_FLAG } from "@/lib/control/types";

/** Longest string kept verbatim in a non-image field. */
export const CACHE_MAX_TEXT_CHARS = 200_000;
/** Longest base64 payload kept for one image block. */
export const CACHE_MAX_IMAGE_CHARS = 8_000_000;
/** Hard cap for one serialized message; images are dropped before it is hit. */
export const CACHE_MAX_MESSAGE_CHARS = 16_000_000;

const TEXT_SUFFIX = "\n…(truncated)";
const STUB_TEXT = "…(truncated)";

export const LEGACY_TRUNCATED_NOTICE =
  "…(truncated) 该工具输出超过旧版缓存上限（500 KB），内容未能保存。发送一条消息让会话重新同步后即可恢复。";

export interface CacheSerializeResult {
  json: string;
  truncated: boolean;
}

interface ClampState {
  truncated: boolean;
  dropImages: boolean;
  /** Objects on the current path, so a cycle becomes `null` instead of a hang. */
  ancestors: Set<object>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fast read-only check for whether `value` needs clamping (oversized text,
 * oversized image, bigint, or circular reference). Avoids allocating cloned
 * objects/arrays for the 99% of ordinary messages that fit within cache caps.
 */
function needsClamp(
  value: unknown,
  key: string | null,
  parent: Record<string, unknown> | null,
  ancestors: Set<object>,
): boolean {
  if (typeof value === "string") {
    if (key === "data" && parent?.type === "image") {
      return value.length > CACHE_MAX_IMAGE_CHARS;
    }
    return value.length > CACHE_MAX_TEXT_CHARS;
  }
  if (typeof value === "bigint") return true;
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return true;
    ancestors.add(value);
    for (let i = 0; i < value.length; i++) {
      if (needsClamp(value[i], null, null, ancestors)) {
        ancestors.delete(value);
        return true;
      }
    }
    ancestors.delete(value);
    return false;
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) return true;
    ancestors.add(value);
    for (const k in value) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        if (needsClamp(value[k], k, value, ancestors)) {
          ancestors.delete(value);
          return true;
        }
      }
    }
    ancestors.delete(value);
    return false;
  }
  return false;
}

function clamp(
  value: unknown,
  key: string | null,
  parent: Record<string, unknown> | null,
  state: ClampState,
): unknown {
  if (typeof value === "string") {
    if (key === "data" && parent?.type === "image") {
      if (state.dropImages || value.length > CACHE_MAX_IMAGE_CHARS) {
        state.truncated = true;
        return "";
      }
      return value;
    }
    if (value.length > CACHE_MAX_TEXT_CHARS) {
      state.truncated = true;
      return value.slice(0, CACHE_MAX_TEXT_CHARS) + TEXT_SUFFIX;
    }
    return value;
  }
  if (typeof value === "bigint") {
    state.truncated = true;
    return String(value);
  }
  if (Array.isArray(value)) {
    if (state.ancestors.has(value)) {
      state.truncated = true;
      return null;
    }
    state.ancestors.add(value);
    const out = value.map((item) => clamp(item, null, null, state));
    state.ancestors.delete(value);
    return out;
  }
  if (isPlainObject(value)) {
    if (state.ancestors.has(value)) {
      state.truncated = true;
      return null;
    }
    state.ancestors.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = clamp(v, k, value, state);
    state.ancestors.delete(value);
    return out;
  }
  return value;
}

/** Identity-only fallback: what the transcript needs to keep the row in place. */
function identityStub(message: unknown): Record<string, unknown> {
  const stub: Record<string, unknown> = {
    content: [{ type: "text", text: STUB_TEXT }],
  };
  if (isPlainObject(message)) {
    for (const key of ["role", "timestamp", "id", "toolCallId", "toolName", "isError"]) {
      const value = message[key];
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        stub[key] = value;
      }
    }
  }
  stub[MESSAGE_TRUNCATED_FLAG] = true;
  return stub;
}

/**
 * Serialize one pi message for the cache. The result is always valid JSON and
 * never longer than `CACHE_MAX_MESSAGE_CHARS`.
 */
export function serializeMessageForCache(message: unknown): CacheSerializeResult {
  // Fast zero-clone path: most messages fit well under all caps and have no
  // cycles or BigInts, so serialize directly without deep-copying objects/images.
  try {
    if (!needsClamp(message, null, null, new Set())) {
      const fastJson = JSON.stringify(message) ?? "null";
      if (fastJson.length <= CACHE_MAX_MESSAGE_CHARS) {
        return { json: fastJson, truncated: false };
      }
    }
  } catch {
    // Fall through to structured clamp + stub path.
  }

  const state: ClampState = { truncated: false, dropImages: false, ancestors: new Set() };
  try {
    let clamped = clamp(message, null, null, state);
    let json = JSON.stringify(clamped) ?? "null";
    if (json.length > CACHE_MAX_MESSAGE_CHARS) {
      state.dropImages = true;
      state.truncated = true;
      clamped = clamp(message, null, null, state);
      json = JSON.stringify(clamped) ?? "null";
    }
    if (state.truncated && isPlainObject(clamped)) {
      clamped = { ...clamped, [MESSAGE_TRUNCATED_FLAG]: true };
      json = JSON.stringify(clamped) ?? json;
    }
    if (json.length > CACHE_MAX_MESSAGE_CHARS) {
      return { json: JSON.stringify(identityStub(message)), truncated: true };
    }
    return { json, truncated: state.truncated };
  } catch {
    return { json: JSON.stringify(identityStub(message)), truncated: true };
  }
}

/**
 * Text-only view of a message's `content` for the `content_json` column.
 * Nothing reads that column today; it must not duplicate image payloads, which
 * already live in `raw_json`.
 */
export function serializeContentForCache(content: unknown): string {
  const state: ClampState = { truncated: false, dropImages: true, ancestors: new Set() };
  try {
    const json = JSON.stringify(clamp(content, null, null, state)) ?? "[]";
    return json.length > CACHE_MAX_MESSAGE_CHARS ? "[]" : json;
  } catch {
    return "[]";
  }
}

export interface CachedRowLike {
  role: string;
  rawJson: string;
  timestamp: number;
}

export interface RecoveredToolResult {
  role: "toolResult";
  toolCallId: string;
  toolName: string | null;
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
  timestamp: number;
  [MESSAGE_TRUNCATED_FLAG]: true;
}

const TOOL_CALL_ID = /"toolCallId"\s*:\s*"([^"]+)"/;
const TOOL_NAME = /"toolName"\s*:\s*"([^"]+)"/;

/**
 * Rows written before the structured serializer are cut mid-JSON. A tool result
 * keeps its call id and name ahead of `content`, so the transcript can still
 * show a placeholder card instead of a tool call with no result at all.
 */
export function recoverTruncatedRow(row: CachedRowLike): RecoveredToolResult | null {
  if (row.role !== "toolResult") return null;
  const toolCallId = TOOL_CALL_ID.exec(row.rawJson)?.[1];
  if (!toolCallId) return null;
  return {
    role: "toolResult",
    toolCallId,
    toolName: TOOL_NAME.exec(row.rawJson)?.[1] ?? null,
    content: [{ type: "text", text: LEGACY_TRUNCATED_NOTICE }],
    isError: false,
    timestamp: row.timestamp,
    [MESSAGE_TRUNCATED_FLAG]: true,
  };
}
