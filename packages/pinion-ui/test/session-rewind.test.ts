import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@/lib/control/types";
import {
  computeErrorRewindCount,
  computeSafeRewindCount,
  rewindPiSessionJsonl,
} from "@/lib/pi/rewind";

function makeJsonl(entries: Array<Record<string, unknown>>): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("session rewind (JSONL & toolCall pairing safety)", () => {
  test("computeSafeRewindCount never splits an assistant(toolCall) + toolResult group", () => {
    const msgs: AgentMessage[] = [
      { role: "system", content: [], timestamp: 1 },
      { role: "user", content: [{ type: "text", text: "draw" }], timestamp: 2 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "eda_sch_place", arguments: {} }],
        timestamp: 3,
      },
      { role: "toolResult", toolCallId: "c1", toolName: "eda_sch_place", content: [], timestamp: 4 },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "c2", name: "eda_sch_connect", arguments: {} },
          { type: "toolCall", id: "c3", name: "eda_drc_check", arguments: {} },
        ],
        timestamp: 5,
      },
      { role: "toolResult", toolCallId: "c2", toolName: "eda_sch_connect", content: [], timestamp: 6 },
      { role: "toolResult", toolCallId: "c3", toolName: "eda_drc_check", content: [], timestamp: 7 },
    ];

    // Cutting right after completed group (keep=4) is completely valid
    expect(computeSafeRewindCount(msgs, 4)).toBe(4);
    // Cutting right after assistant(toolCall) before its toolResults (keep=5) backs up to 4
    expect(computeSafeRewindCount(msgs, 5)).toBe(4);
    // Cutting between toolResult c2 and toolResult c3 (keep=6) backs up to 4
    expect(computeSafeRewindCount(msgs, 6)).toBe(4);
  });

  test("computeErrorRewindCount strips poisoning toolCall + toolResult on 400 invalid image error", () => {
    const msgs: AgentMessage[] = [
      { role: "system", content: [], timestamp: 1 },
      { role: "user", content: [{ type: "text", text: "draw" }], timestamp: 2 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "eda_sch_connect", arguments: {} }],
        timestamp: 3,
      },
      { role: "toolResult", toolCallId: "c1", toolName: "eda_sch_connect", content: [], timestamp: 4 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c2", name: "eda_render_schematic", arguments: {} }],
        timestamp: 5,
      },
      {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "eda_render_schematic",
        content: [{ type: "image", mimeType: "image/png", data: "UEsDB..." }],
        timestamp: 6,
      },
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: '400 {"error":{"type":"invalid_request_error","message":"invalid image content"}}',
        timestamp: 7,
      },
    ];

    // Error at index 6 was caused by toolResult at index 5 -> backs up to 4 (right after eda_sch_connect!)
    expect(computeErrorRewindCount(msgs, 6)).toBe(4);

    // Non-poisoning transient error (503) only drops the error itself (keeps index 0..5)
    const transient = msgs.slice();
    transient[6] = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
      timestamp: 7,
    };
    expect(computeErrorRewindCount(transient, 6)).toBe(6);
  });

  test("rewindPiSessionJsonl preserves headers, strips bad render + errors, and supports timestamp lookup", () => {
    const raw = makeJsonl([
      { type: "session", version: 3, id: "sess-1" },
      { type: "model_change", id: "e1", parentId: null, modelId: "glm-5.3" },
      { type: "thinking_level_change", id: "e2", parentId: "e1", thinkingLevel: "low" },
      { type: "message", id: "m0", parentId: "e2", message: { role: "system", content: [], timestamp: 100 } },
      { type: "message", id: "m1", parentId: "m0", message: { role: "user", content: [{ type: "text", text: "go" }], timestamp: 200 } },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "eda_sch_connect", arguments: {} }], timestamp: 300 },
      },
      {
        type: "message",
        id: "m3",
        parentId: "m2",
        message: { role: "toolResult", toolCallId: "t1", toolName: "eda_sch_connect", content: [], timestamp: 400 },
      },
      {
        type: "message",
        id: "m4",
        parentId: "m3",
        message: { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "eda_render_schematic", arguments: {} }], timestamp: 500 },
      },
      {
        type: "message",
        id: "m5",
        parentId: "m4",
        message: { role: "toolResult", toolCallId: "t2", toolName: "eda_render_schematic", content: [], timestamp: 600 },
      },
      {
        type: "message",
        id: "m6",
        parentId: "m5",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "400 invalid image content: unknown format",
          timestamp: 700,
        },
      },
    ]);

    // 1. Error recovery targeting timestamp 700 (even with mismatched keepCount) drops m4+m5+m6!
    const recovered = rewindPiSessionJsonl(raw, {
      keepCount: 2,
      targetTimestamp: 700,
      targetRole: "assistant",
      mode: "error_recovery",
    });
    expect(recovered.originalMessageCount).toBe(7);
    expect(recovered.keptMessageCount).toBe(4);
    expect(recovered.removedMessageCount).toBe(3);
    expect(recovered.adjustedCut).toBe(true);
    const outLines = recovered.jsonl.trim().split("\n").map((l) => JSON.parse(l) as { type: string; id?: string });
    expect(outLines.map((o) => o.id ?? o.type)).toEqual(["sess-1", "e1", "e2", "m0", "m1", "m2", "m3"]);

    // 2. Rewinding to 0 keeps only header & model/thinking metadata
    const empty = rewindPiSessionJsonl(raw, { keepCount: 0 });
    expect(empty.keptMessageCount).toBe(0);
    expect(empty.removedMessageCount).toBe(7);
    const emptyLines = empty.jsonl.trim().split("\n").map((l) => JSON.parse(l) as { type: string; id?: string });
    expect(emptyLines.map((o) => o.id ?? o.type)).toEqual(["sess-1", "e1", "e2"]);
  });
});
