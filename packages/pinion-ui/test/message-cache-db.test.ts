/**
 * Cache round-trip against a temp DB: a tool result with a rendered schematic
 * must survive `persistMessages` → `readCachedMessages`, and a row left corrupt
 * by the old 500 KB slice must surface as a visible placeholder instead of
 * disappearing from the transcript.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "@/lib/db";
import { messages, sessions } from "@/lib/db/schema";
import { persistMessages, readCachedMessages } from "@/lib/pi/manager";
import { cleanupDbs, freshDb, uniqueId } from "./helpers/test-env";

beforeEach(async () => {
  await freshDb();
});

afterAll(async () => {
  await cleanupDbs();
});

async function seedSession(): Promise<string> {
  const db = await getDb();
  const id = uniqueId("s");
  const now = Date.now();
  db.insert(sessions)
    .values({ id, name: "cache", cwd: "/tmp", createdAt: now, updatedAt: now })
    .run();
  return id;
}

describe("message cache round-trip", () => {
  test("a rendered schematic tool result stays readable", async () => {
    const id = await seedSession();
    await persistMessages(id, [
      { role: "user", content: [{ type: "text", text: "render P1" }], timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "call_render",
        toolName: "eda_render_schematic",
        content: [
          { type: "text", text: '{"ok":true,"page":"P1"}' },
          { type: "image", data: "A".repeat(900_000), mimeType: "image/jpeg" },
        ],
        timestamp: 2,
      } as never,
    ]);

    const cached = await readCachedMessages(id);
    expect(cached).toHaveLength(2);
    const result = cached[1] as {
      toolCallId?: string;
      content?: Array<{ type: string; data?: string }>;
    };
    expect(result.toolCallId).toBe("call_render");
    expect(result.content?.[1]?.type).toBe("image");
    expect(result.content?.[1]?.data?.length).toBe(900_000);
  });

  test("a row truncated by the old 500 KB slice becomes a visible placeholder", async () => {
    const id = await seedSession();
    const db = await getDb();
    db.insert(messages)
      .values({
        sessionId: id,
        role: "toolResult",
        contentJson: '[{"type":"text","text":"{\"ok\":true',
        rawJson:
          '{"role":"toolResult","toolCallId":"call_legacy","toolName":"eda_render_schematic",' +
          '"content":[{"type":"text","text":"{\"ok\":true"},{"type":"image","data":"/9j/4A',
        timestamp: 3,
      })
      .run();

    const cached = await readCachedMessages(id);
    expect(cached).toHaveLength(1);
    const recovered = cached[0] as {
      toolCallId?: string;
      toolName?: string;
      content?: Array<{ type: string; text?: string }>;
    };
    expect(recovered.toolCallId).toBe("call_legacy");
    expect(recovered.toolName).toBe("eda_render_schematic");
    expect(recovered.content?.[0]?.text).toContain("truncated");
  });
});
