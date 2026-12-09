/**
 * Smooth streaming output & gliding input tests:
 * surrogate-safe pacing math, highlight reveal buckets, DOM text-slice
 * collection, non-streaming instant render, and Composer caret overlay.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { Window } from "happy-dom";
import {
  REVEAL_DURATION_MS,
  REVEAL_STEPS,
  collectTextSlices,
  revealBucket,
  snapCodePointBoundary,
  stepSmoothReveal,
} from "@/lib/smooth-stream";
import { parseAppearancePrefs } from "@/lib/appearance";
import { AppearanceSettingsSection } from "@/components/AppearanceSettingsSection";
import { Composer } from "@/components/Composer";
import { MessageItem } from "@/components/MessageItem";
import type { AgentMessage } from "@/lib/control/types";

describe("smooth streaming pacer math", () => {
  test("snapCodePointBoundary never splits UTF-16 surrogate pairs", () => {
    const text = "Hi 🚀✨ ok";
    // '🚀' sits at indices 3..4 (high surrogate at 3, low surrogate at 4)
    expect(snapCodePointBoundary(text, 3)).toBe(3);
    expect(snapCodePointBoundary(text, 4)).toBe(5);
    expect(snapCodePointBoundary(text, 5)).toBe(5);
    expect(snapCodePointBoundary(text, 999)).toBe(text.length);
  });

  test("stepSmoothReveal advances smoothly, speeds up with backlog, and snaps huge jumps", () => {
    const sample = "A".repeat(200);
    const smallStep = stepSmoothReveal(0, "Hello world", 16.7, false);
    expect(smallStep).toBeGreaterThan(0);
    expect(smallStep).toBeLessThan("Hello world".length);

    const bigBacklogStep = stepSmoothReveal(0, sample, 16.7, false);
    expect(bigBacklogStep).toBeGreaterThan(smallStep);

    const settlingStep = stepSmoothReveal(0, sample, 16.7, true);
    expect(settlingStep).toBeGreaterThan(bigBacklogStep);

    const giant = "B".repeat(1200);
    expect(stepSmoothReveal(0, giant, 16.7, false)).toBe(giant.length);
  });

  test("revealBucket partitions fade duration across steps and expires cleanly", () => {
    expect(revealBucket(0)).toBe(0);
    expect(revealBucket(REVEAL_DURATION_MS / 2)).toBe(Math.floor(REVEAL_STEPS / 2));
    expect(revealBucket(REVEAL_DURATION_MS - 1)).toBe(REVEAL_STEPS - 1);
    expect(revealBucket(REVEAL_DURATION_MS)).toBe(-1);
    expect(revealBucket(REVEAL_DURATION_MS + 100)).toBe(-1);
  });

  test("collectTextSlices aggregates offsets across nested inline elements", () => {
    const win = new Window();
    const root = win.document.createElement("div");
    root.innerHTML = "<p>Hello <strong>world</strong> <code>42</code>!</p>";
    const { slices, totalLength } = collectTextSlices(root as unknown as Node);
    expect(totalLength).toBe("Hello world 42!".length);
    expect(slices.length).toBe(5);
    expect(slices[0]!.start).toBe(0);
    expect(slices[slices.length - 1]!.end).toBe(totalLength);
  });
});

describe("smooth output & input UI integration", () => {
  test("appearance prefs parse smoothStream and smoothInput toggles", () => {
    const off = parseAppearancePrefs(JSON.stringify({ smoothStream: false, smoothInput: false }));
    expect(off.smoothStream).toBe(false);
    expect(off.smoothInput).toBe(false);
  });

  test("non-streaming assistant message renders complete text immediately", () => {
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: "Complete historical answer without delay." }],
    } as unknown as AgentMessage;
    const html = renderToString(
      createElement(MessageItem, {
        message: msg,
        toolResults: new Map(),
        toolLive: {},
        streaming: false,
      }),
    );
    expect(html).toContain("Complete historical answer without delay.");
    expect(html).not.toContain("streaming-caret");
  });

  test("Composer renders the gliding caret overlay and smooth textarea class", () => {
    const html = renderToString(
      createElement(Composer, {
        streaming: false,
        compacting: false,
        queueCounts: { steering: 0, followUp: 0 },
        onSend: () => {},
        onAbort: () => {},
      }),
    );
    expect(html).toContain("composer-caret");
    expect(html).toContain("composer-textarea-smooth");
  });

  test("AppearanceSettingsSection exposes both smooth output and smooth input switches", () => {
    const html = renderToString(createElement(AppearanceSettingsSection));
    expect(html).toContain("流式平滑输出");
    expect(html).toContain("丝滑输入与跟随光标");
  });
});
