/**
 * Isomorphic helpers for deferred image payloads on large session transcripts.
 *
 * When a browser client requests a session or message list with `?deferImages=1`,
 * large inline base64 image blocks (typically 100 KB - 3.6 MB rendered schematics
 * or PCB previews) are replaced with tiny URL stubs pointing at the on-demand
 * binary image endpoint (`/api/sessions/:id/image?msg=...&block=...&ts=...`).
 *
 * Keeping this module free of server/React imports lets both the control plane
 * and the browser UI share the contract cleanly.
 */
import type { AgentMessage } from "@/lib/control/types";

/**
 * Inline base64 payloads at or above this character length (~12 KB decoded)
 * are replaced with deferred binary URL stubs when `?deferImages=1` is active.
 */
export const DEFER_IMAGE_MIN_CHARS = 16_384;

export interface DeferredImageBlock {
  type: "image";
  mimeType: string;
  deferred: true;
  url: string;
  dataBytes: number;
}

export function sessionImageUrl(
  sessionId: string,
  msgIndex: number,
  blockIndex: number,
  timestamp?: number,
): string {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/image?msg=${msgIndex}&block=${blockIndex}`;
  return typeof timestamp === "number" && Number.isFinite(timestamp)
    ? `${base}&ts=${timestamp}`
    : base;
}

export function isDeferredImageBlock(block: unknown): block is DeferredImageBlock {
  if (!block || typeof block !== "object") return false;
  const b = block as Record<string, unknown>;
  return b.type === "image" && b.deferred === true && typeof b.url === "string" && b.url.length > 0;
}

/**
 * Replace large inline base64 image blocks in `messages` with lightweight URL
 * stubs. Messages without large inline images are returned by reference with
 * zero cloning.
 */
export function deferMessageImages(
  sessionId: string,
  messages: AgentMessage[],
  minChars: number = DEFER_IMAGE_MIN_CHARS,
): AgentMessage[] {
  let changed = false;
  const out = new Array<AgentMessage>(messages.length);

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const msg = messages[msgIndex]!;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content) || content.length === 0) {
      out[msgIndex] = msg;
      continue;
    }

    let msgChanged = false;
    let nextContent: unknown[] | null = null;
    const ts =
      typeof (msg as { timestamp?: unknown }).timestamp === "number"
        ? (msg as { timestamp: number }).timestamp
        : undefined;

    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const blk = content[blockIndex] as Record<string, unknown> | null | undefined;
      if (
        blk &&
        typeof blk === "object" &&
        blk.type === "image" &&
        typeof blk.data === "string" &&
        blk.data.length >= minChars
      ) {
        if (!nextContent) nextContent = content.slice(0, blockIndex);
        msgChanged = true;
        const mimeType =
          typeof blk.mimeType === "string" && blk.mimeType.trim()
            ? blk.mimeType.trim()
            : "image/png";
        const stub: DeferredImageBlock = {
          type: "image",
          mimeType,
          deferred: true,
          url: sessionImageUrl(sessionId, msgIndex, blockIndex, ts),
          dataBytes: Math.floor((blk.data.length * 3) / 4),
        };
        nextContent.push(stub);
      } else if (nextContent) {
        nextContent.push(blk);
      }
    }

    if (msgChanged && nextContent) {
      changed = true;
      out[msgIndex] = { ...msg, content: nextContent } as AgentMessage;
    } else {
      out[msgIndex] = msg;
    }
  }

  return changed ? out : messages;
}

const ALLOWED_IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/avif",
]);

/** Normalize an image MIME type for safe binary HTTP delivery (never HTML/script). */
export function safeImageMimeType(raw?: unknown): string {
  if (typeof raw !== "string") return "image/png";
  const normalized = raw.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (normalized === "image/jpg") return "image/jpeg";
  return ALLOWED_IMAGE_MIME.has(normalized) ? normalized : "image/png";
}
