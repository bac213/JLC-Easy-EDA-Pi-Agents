/**
 * Performance & correctness tests for session loading optimizations:
 * 1. Transactional & incremental `persistMessages` (skip unchanged, append-only tail,
 *    exact hash detection on middle mutation, rewind truncation, UTF-8/emoji safety).
 * 2. Bulk SQL `sessions.list()` counts & previews (including huge base64 image rows
 *    and corrupt rows, avoiding N+1 queries and multi-MB JSON parses).
 * 3. Backward-compatible deferred image mode (`?deferImages=1`) + on-demand binary
 *    image route (`GET /api/sessions/[id]/image`) + collapsed historical ToolCallCard.
 *
 * Uses isolated temporary SQLite databases via `freshDb()` — NEVER touches `data/pinion.db`.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { GET as getSessionDetail } from "@/app/api/sessions/[id]/route";
import { GET as getSessionMessages } from "@/app/api/sessions/[id]/messages/route";
import { GET as getSessionImage } from "@/app/api/sessions/[id]/image/route";
import { createControlPlane } from "@/lib/control";
import type { AgentMessage, ToolCallContent } from "@/lib/control/types";
import { getDb } from "@/lib/db";
import { messages as messagesTable, sessions as sessionsTable } from "@/lib/db/schema";
import { DEFER_IMAGE_MIN_CHARS, deferMessageImages } from "@/lib/deferred-images";
import { persistMessages, readCachedMessages } from "@/lib/pi/manager";
import { loadReactDom } from "./helpers/dom";
import { cleanupDbs, freshDb, uniqueId } from "./helpers/test-env";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const control = createControlPlane();

beforeEach(async () => {
  await freshDb();
});

afterAll(async () => {
  await cleanupDbs();
});

async function seedSession(name = "perf-session"): Promise<string> {
  const db = await getDb();
  const id = uniqueId("perf");
  const now = Date.now();
  db.insert(sessionsTable)
    .values({ id, name, cwd: "/tmp", createdAt: now, updatedAt: now })
    .run();
  return id;
}

function makeFakePngBase64(byteSize: number): { bytes: Uint8Array<ArrayBuffer>; b64: string } {
  const bytes = new Uint8Array(new ArrayBuffer(byteSize));
  // PNG magic header
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < byteSize; i++) bytes[i] = (i * 31) & 0xff;
  return { bytes, b64: Buffer.from(bytes).toString("base64") };
}

describe("persistMessages transactional & incremental cache", () => {
  test("skips unchanged rewrites, appends only new tail rows, and catches in-place mutations", async () => {
    const id = await seedSession();
    const db = await getDb();

    const m0 = { role: "user", content: "检查电源芯片 🚀", timestamp: 1000 } as unknown as AgentMessage;
    const m1 = {
      role: "assistant",
      content: [{ type: "text", text: "好的，先渲染原理图 ✅" }],
      timestamp: 2000,
    } as unknown as AgentMessage;

    await persistMessages(id, [m0, m1]);

    const rowsAfterInitial = db
      .select({ id: messagesTable.id, contentJson: messagesTable.contentJson })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, id))
      .orderBy(asc(messagesTable.id))
      .all();
    expect(rowsAfterInitial).toHaveLength(2);
    // Unused content_json column should stay "[]" instead of double-clamping content.
    expect(rowsAfterInitial.every((r) => r.contentJson === "[]")).toBe(true);
    const initialIds = rowsAfterInitial.map((r) => r.id);

    // 1. Re-persisting the exact same list must be a no-op (row IDs unchanged).
    await persistMessages(id, [
      { ...m0 },
      { ...m1 },
    ]);
    const idsAfterNoop = db
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, id))
      .orderBy(asc(messagesTable.id))
      .all()
      .map((r) => r.id);
    expect(idsAfterNoop).toEqual(initialIds);

    // 2. Appending a 3rd message must keep the first 2 row IDs intact (append-only).
    const m2 = {
      role: "assistant",
      content: [{ type: "text", text: "第三条消息" }],
      timestamp: 3000,
    } as unknown as AgentMessage;
    await persistMessages(id, [m0, m1, m2]);
    const idsAfterAppend = db
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, id))
      .orderBy(asc(messagesTable.id))
      .all()
      .map((r) => r.id);
    expect(idsAfterAppend).toHaveLength(3);
    expect(idsAfterAppend.slice(0, 2)).toEqual(initialIds);

    // 3. Mutating message #1 in place (SAME role, SAME timestamp, SAME byte length!)
    //    must be detected by content hash and rewrite only from index 1 onward.
    const m1Mutated = {
      role: "assistant",
      content: [{ type: "text", text: "好的，改渲染原理图 ✅" }],
      timestamp: 2000,
    } as unknown as AgentMessage;
    await persistMessages(id, [m0, m1Mutated, m2]);
    const idsAfterMutation = db
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, id))
      .orderBy(asc(messagesTable.id))
      .all()
      .map((r) => r.id);
    expect(idsAfterMutation[0]).toBe(initialIds[0]); // index 0 preserved
    expect(idsAfterMutation[1]).not.toBe(initialIds[1]); // index 1 rewritten
    const reread = await readCachedMessages(id);
    expect((reread[1] as { content?: Array<{ text?: string }> }).content?.[0]?.text).toBe(
      "好的，改渲染原理图 ✅",
    );

    // 4. Shrinking (rewind) keeps preserved prefix IDs and deletes only removed tail.
    await persistMessages(id, [m0]);
    const idsAfterRewind = db
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, id))
      .orderBy(asc(messagesTable.id))
      .all()
      .map((r) => r.id);
    expect(idsAfterRewind).toEqual([initialIds[0]]);
  });
});

describe("sessions.list() bulk aggregation & large-row preview extraction", () => {
  test("computes accurate counts and previews across normal, huge-image, and corrupt rows", async () => {
    const db = await getDb();
    const { b64: bigPng } = makeFakePngBase64(120_000); // ~160 KB base64 (> 64 KB snippet cutoff)

    const sText = await seedSession("s-text");
    await persistMessages(sText, [
      { role: "user", content: "hi", timestamp: 1 } as unknown as AgentMessage,
      { role: "assistant", content: [{ type: "text", text: "Final assistant answer" }], timestamp: 2 } as unknown as AgentMessage,
    ]);

    const sHugeImg = await seedSession("s-huge-img");
    await persistMessages(sHugeImg, [
      { role: "user", content: "render", timestamp: 1 } as unknown as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "eda_render_schematic",
        content: [
          { type: "text", text: '{"ok":true,"page":"POWER"}' },
          { type: "image", mimeType: "image/png", data: bigPng },
        ],
        timestamp: 2,
      } as unknown as AgentMessage,
    ]);

    const sEmpty = await seedSession("s-empty");

    const sCorruptLarge = await seedSession("s-corrupt-large");
    db.insert(messagesTable)
      .values({
        sessionId: sCorruptLarge,
        role: "toolResult",
        contentJson: "[]",
        rawJson: '{"role":"toolResult","content":[{"type":"image","data":"' + "A".repeat(80_000),
        timestamp: 3,
      })
      .run();

    const { sessions } = await control.sessions.list();
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(byId.get(sText)?.messageCount).toBe(2);
    expect(byId.get(sText)?.preview).toBe("Final assistant answer");

    expect(byId.get(sHugeImg)?.messageCount).toBe(2);
    expect(byId.get(sHugeImg)?.preview).toBe('{"ok":true,"page":"POWER"}');

    expect(byId.get(sEmpty)?.messageCount).toBe(0);
    expect(byId.get(sEmpty)?.preview).toBeNull();

    expect(byId.get(sCorruptLarge)?.messageCount).toBe(1);
    expect(byId.get(sCorruptLarge)?.preview).toBeNull();
  });
});

describe("deferred image loading & binary image route", () => {
  test("deferMessageImages replaces large inline base64 images and keeps tiny images inline", () => {
    const tiny = "A".repeat(128);
    const large = "B".repeat(DEFER_IMAGE_MIN_CHARS + 500);
    const input = [
      { role: "user", content: "hello", timestamp: 10 },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "eda_render_schematic",
        content: [
          { type: "text", text: "ok" },
          { type: "image", mimeType: "image/png", data: tiny },
          { type: "image", mimeType: "image/jpeg", data: large },
        ],
        timestamp: 20,
      },
    ] as unknown as AgentMessage[];

    const deferred = deferMessageImages("sess-1", input);
    // Non-image message keeps exact reference.
    expect(deferred[0]).toBe(input[0]);

    const blocks = (deferred[1] as { content: Array<Record<string, unknown>> }).content;
    expect(blocks[0]).toEqual({ type: "text", text: "ok" });
    expect(blocks[1]).toEqual({ type: "image", mimeType: "image/png", data: tiny });
    expect(blocks[2]).toEqual({
      type: "image",
      mimeType: "image/jpeg",
      deferred: true,
      url: "/api/sessions/sess-1/image?msg=1&block=2&ts=20",
      dataBytes: Math.floor((large.length * 3) / 4),
    });
    expect("data" in blocks[2]!).toBe(false);
  });

  test("HTTP routes keep inline base64 by default, defer with ?deferImages=1, and serve binary PNGs", async () => {
    const id = await seedSession("img-session");
    const { bytes: pngBytes, b64: pngB64 } = makeFakePngBase64(32_000); // ~42.6 KB base64
    await persistMessages(id, [
      { role: "user", content: "render board", timestamp: 100 } as unknown as AgentMessage,
      {
        role: "toolResult",
        toolCallId: "c-render",
        toolName: "eda_render_schematic",
        content: [
          { type: "text", text: '{"ok":true}' },
          { type: "image", mimeType: "image/png", data: pngB64 },
        ],
        timestamp: 200,
      } as unknown as AgentMessage,
    ]);

    const params = Promise.resolve({ id });

    // 1. Default GET /api/sessions/[id] stays 100% backward compatible (inline base64).
    const defaultRes = await getSessionDetail(
      new Request(`http://localhost:3000/api/sessions/${id}`),
      { params },
    );
    expect(defaultRes.status).toBe(200);
    const defaultJson = (await defaultRes.json()) as {
      data: { messages: Array<{ content?: Array<Record<string, unknown>> }> };
    };
    expect(defaultJson.data.messages[1]?.content?.[1]?.data).toBe(pngB64);

    // 2. ?deferImages=1 shrinks payload dramatically and returns binary URL stub.
    const deferredDetailRes = await getSessionDetail(
      new Request(`http://localhost:3000/api/sessions/${id}?deferImages=1`),
      { params },
    );
    const deferredDetailText = await deferredDetailRes.text();
    expect(deferredDetailText.length).toBeLessThan(2000);
    const deferredDetail = JSON.parse(deferredDetailText) as {
      data: { messages: Array<{ content?: Array<Record<string, unknown>> }> };
    };
    const stub = deferredDetail.data.messages[1]?.content?.[1] as {
      deferred?: boolean;
      url?: string;
      data?: string;
    };
    expect(stub.deferred).toBe(true);
    expect(stub.data).toBeUndefined();
    expect(stub.url).toBe(`/api/sessions/${id}/image?msg=1&block=1&ts=200`);

    // 3. ?deferImages=1 also works on /api/sessions/[id]/messages.
    const deferredMsgsRes = await getSessionMessages(
      new Request(`http://localhost:3000/api/sessions/${id}/messages?deferImages=1`),
      { params },
    );
    const deferredMsgs = (await deferredMsgsRes.json()) as {
      data: { messages: Array<{ content?: Array<Record<string, unknown>> }> };
    };
    expect(deferredMsgs.data.messages[1]?.content?.[1]?.deferred).toBe(true);

    // 4. On-demand binary image route returns exact PNG bytes + security/cache headers.
    const imgRes = await getSessionImage(
      new Request(`http://localhost:3000${stub.url!}`),
      { params },
    );
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(imgRes.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(imgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(imgRes.headers.get("content-security-policy")).toContain("sandbox");
    const receivedBytes = new Uint8Array(await imgRes.arrayBuffer());
    expect(receivedBytes).toEqual(pngBytes);

    // 5. Timestamp fallback recovers the image even if msg index shifted.
    const shiftedRes = await getSessionImage(
      new Request(`http://localhost:3000/api/sessions/${id}/image?msg=0&block=1&ts=200`),
      { params },
    );
    expect(shiftedRes.status).toBe(200);
    expect(new Uint8Array(await shiftedRes.arrayBuffer())).toEqual(pngBytes);

    // 6. Invalid coordinates → 400; missing block → 404.
    const badReq = await getSessionImage(
      new Request(`http://localhost:3000/api/sessions/${id}/image?msg=-1&block=0`),
      { params },
    );
    expect(badReq.status).toBe(400);

    const missingBlock = await getSessionImage(
      new Request(`http://localhost:3000/api/sessions/${id}/image?msg=1&block=99`),
      { params },
    );
    expect(missingBlock.status).toBe(404);
  });

  test("historical ToolCallCard stays collapsed with badge when autoExpandMedia=false and renders deferred URL on click", async () => {
    const win = new Window({ width: 1024, height: 768, url: "http://localhost:3000/" });
    const g = globalThis as unknown as Record<string, unknown>;
    const w = win as unknown as Record<string, unknown>;
    const keys = [
      "window",
      "document",
      "navigator",
      "HTMLElement",
      "HTMLDivElement",
      "HTMLButtonElement",
      "HTMLImageElement",
      "Element",
      "Node",
      "Text",
      "Comment",
      "DocumentFragment",
      "Event",
      "CustomEvent",
      "MouseEvent",
      "KeyboardEvent",
      "getComputedStyle",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ];
    for (const k of keys) g[k] = k === "window" ? win : w[k];

    let root: Root | null = null;
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const { createRoot } = await loadReactDom();
      const { ToolCallCard } = await import("@/components/ToolCallCard");

      const call: ToolCallContent = {
        type: "toolCall",
        id: "c-hist",
        name: "eda_render_schematic",
        arguments: { page: "P1" },
      };
      const result = {
        role: "toolResult",
        toolCallId: "c-hist",
        toolName: "eda_render_schematic",
        content: [
          { type: "text", text: '{"ok":true}' },
          {
            type: "image",
            mimeType: "image/png",
            deferred: true,
            url: "/api/sessions/s1/image?msg=10&block=1&ts=999",
          },
        ],
        timestamp: 999,
      } as unknown as AgentMessage;

      await act(async () => {
        root = createRoot(container as unknown as Element);
        root.render(
          createElement(ToolCallCard, {
            call,
            result,
            autoExpandMedia: false,
          }),
        );
      });

      // Stays collapsed initially (no <img> fetched/decoded!) and displays preview badge.
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain("预览图");

      // Expanding renders the lazy binary image URL.
      const btn = container.querySelector("button[aria-expanded]");
      expect(btn).not.toBeNull();
      await act(async () => {
        btn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      });
      const img = container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img!.getAttribute("src")).toBe("/api/sessions/s1/image?msg=10&block=1&ts=999");
      expect(img!.getAttribute("loading")).toBe("lazy");
      expect(img!.getAttribute("decoding")).toBe("async");
    } finally {
      await act(async () => {
        root?.unmount();
      });
      try {
        await win.happyDOM.close();
      } catch {
        /* ignore */
      }
      for (const k of keys) delete g[k];
    }
  });
});
