/**
 * Message cache serialization.
 *
 * Regression: `persistMessages` stored `JSON.stringify(m).slice(0, 500_000)`.
 * A tool result carrying a rendered schematic (≈1 MB of base64 image) hit the
 * cap, the row became invalid JSON, `readCachedMessages` silently skipped it,
 * and the tool card in the transcript showed no result at all.
 *
 * The cache must stay parseable for every row: image payloads are kept, long
 * text is clamped with a marker, and a message that is still too large drops
 * its images instead of being cut mid-JSON.
 */
import { describe, expect, test } from "bun:test";
import {
  CACHE_MAX_MESSAGE_CHARS,
  CACHE_MAX_TEXT_CHARS,
  recoverTruncatedRow,
  serializeMessageForCache,
} from "@/lib/pi/message-cache";

function renderResult(imageChars: number) {
  return {
    role: "toolResult",
    toolCallId: "call_887831edd280ebc13b6beabb",
    toolName: "eda_render_schematic",
    content: [
      { type: "text", text: JSON.stringify({ ok: true, page: "P1", size_kb: 790 }) },
      { type: "image", data: "A".repeat(imageChars), mimeType: "image/jpeg" },
    ],
    timestamp: 1,
  };
}

describe("serializeMessageForCache", () => {
  test("keeps a large image tool result valid and intact", () => {
    const { json, truncated } = serializeMessageForCache(renderResult(1_000_000));
    expect(truncated).toBe(false);
    const parsed = JSON.parse(json);
    expect(parsed.toolCallId).toBe("call_887831edd280ebc13b6beabb");
    expect(parsed.toolName).toBe("eda_render_schematic");
    expect(parsed.content[1].type).toBe("image");
    expect(parsed.content[1].data.length).toBe(1_000_000);
    expect(parsed.__pinionTruncated).toBeUndefined();
  });

  test("clamps oversized text and flags the message", () => {
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(CACHE_MAX_TEXT_CHARS + 5_000) }],
      timestamp: 2,
    };
    const { json, truncated } = serializeMessageForCache(msg);
    expect(truncated).toBe(true);
    const parsed = JSON.parse(json);
    expect(parsed.__pinionTruncated).toBe(true);
    expect(parsed.content[0].text.length).toBeLessThanOrEqual(CACHE_MAX_TEXT_CHARS + 64);
    expect(parsed.content[0].text).toContain("truncated");
  });

  test("drops image payloads when the message still exceeds the cap", () => {
    const msg = renderResult(0);
    msg.content = [
      { type: "text", text: "three renders" },
      { type: "image", data: "A".repeat(6_000_000), mimeType: "image/jpeg" },
      { type: "image", data: "B".repeat(6_000_000), mimeType: "image/jpeg" },
      { type: "image", data: "C".repeat(6_000_000), mimeType: "image/jpeg" },
    ];
    const { json, truncated } = serializeMessageForCache(msg);
    expect(truncated).toBe(true);
    expect(json.length).toBeLessThanOrEqual(CACHE_MAX_MESSAGE_CHARS);
    const parsed = JSON.parse(json);
    expect(parsed.__pinionTruncated).toBe(true);
    expect(parsed.content[0].text).toBe("three renders");
    for (const block of parsed.content.slice(1)) expect(block.data).toBe("");
  });

  test("falls back to a parseable stub for unserializable input", () => {
    const circular: Record<string, unknown> = { role: "assistant", timestamp: 3 };
    circular.self = circular;
    const { json, truncated } = serializeMessageForCache(circular);
    expect(truncated).toBe(true);
    const parsed = JSON.parse(json);
    expect(parsed.role).toBe("assistant");
    expect(parsed.__pinionTruncated).toBe(true);
  });

  test("leaves ordinary messages untouched", () => {
    const msg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Confirm the directory first" },
        { type: "text", text: "Done." },
      ],
      timestamp: 4,
    };
    const { json, truncated } = serializeMessageForCache(msg);
    expect(truncated).toBe(false);
    expect(JSON.parse(json)).toEqual(msg);
  });
});

describe("recoverTruncatedRow", () => {
  test("rebuilds a placeholder tool result from a legacy truncated row", () => {
    const rawJson =
      '{"role":"toolResult","toolCallId":"call_887831edd280ebc13b6beabb",' +
      '"toolName":"eda_render_schematic","content":[{"type":"text","text":"{\"ok\":true"},' +
      '{"type":"image","data":"/9j/4A';
    const recovered = recoverTruncatedRow({
      role: "toolResult",
      rawJson,
      timestamp: 1_700_000_000_000,
    });
    expect(recovered).not.toBeNull();
    expect(recovered?.role).toBe("toolResult");
    expect(recovered?.toolCallId).toBe("call_887831edd280ebc13b6beabb");
    expect(recovered?.toolName).toBe("eda_render_schematic");
    expect(recovered?.timestamp).toBe(1_700_000_000_000);
    const blocks = recovered?.content as Array<{ type: string; text?: string }>;
    expect(blocks[0]?.type).toBe("text");
    expect(blocks[0]?.text).toContain("truncated");
  });

  test("returns null when the row carries no tool call id", () => {
    expect(
      recoverTruncatedRow({
        role: "assistant",
        rawJson: '{"role":"assistant","content":[{"type":"text","text":"half',
        timestamp: 1,
      }),
    ).toBeNull();
  });
});
