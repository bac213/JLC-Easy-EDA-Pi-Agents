/**
 * Mobile chat-header regressions.
 *
 * Bun tests run without a paint engine, so these guard the *mechanism* of the
 * two mobile-header gaps reported after the desktop token-breakdown shipped:
 *
 * 1. The mobile overflow menu (the only way to reach header actions below
 *    `md`) rendered text-only rows, losing the iconography the desktop action
 *    row has. Every menu row must carry its icon.
 *
 * 2. Token / cost / context chips were `lg`-gated, so phones and tablets saw
 *    no usage stats at all. The readout now lives in the composer footer for
 *    every viewport — for live sessions, since a sleeping one has no stats to
 *    show (lazy spawn).
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { ChatView } from "@/components/ChatView";
import { MobileActionsMenu } from "@/components/MobileActionsMenu";
import { UsageStrip } from "@/components/TokenStats";

const MENU_LABELS = [
  "Slash commands",
  "Compact context",
  "Copy last reply",
  "Export session (HTML)",
  "Clear queued messages",
];

describe("mobile overflow menu", () => {
  test("every row keeps its icon next to the label", () => {
    const html = renderToString(createElement(MobileActionsMenu, { onSelect: () => {} }));

    const buttons = html.match(/<button/g) ?? [];
    const icons = html.match(/<svg/g) ?? [];
    expect(buttons.length).toBe(MENU_LABELS.length);
    expect(icons.length).toBe(MENU_LABELS.length); // one icon per row, not text-only

    for (const label of MENU_LABELS) expect(html).toContain(label);
  });

  test("no manual bash console entry (feature removed from the header)", () => {
    const html = renderToString(createElement(MobileActionsMenu, { onSelect: () => {} }));
    expect(html).not.toContain("Bash console");
  });

  test("the desktop header no longer offers a bash command", () => {
    const html = renderToString(
      createElement(ChatView, {
        sessionId: "session-1",
        onRenamed: () => {},
        onSessionCloned: () => {},
      }),
    );
    expect(html).not.toContain("Run a bash command");
  });
});

describe("session usage readout", () => {
  test("a sleeping session renders no usage readout (lazy spawn)", () => {
    const html = renderToString(
      createElement(ChatView, {
        sessionId: "session-1",
        onRenamed: () => {},
        onSessionCloned: () => {},
      }),
    );
    // No live process ⇒ no stats ⇒ nothing to show. The readout appears once
    // the session reports stats (see test/composer-intent.test.ts).
    expect(html).not.toContain('aria-label="用量详情"');
  });

  test("strip shows counters, tokens, cost and context once stats arrive", () => {
    const html = renderToString(
      createElement(UsageStrip, {
        tokens: { input: 50_000, output: 10_000, cacheRead: 40_000, cacheWrite: 5_000, total: 105_000 },
        cost: 0.45,
        ctx: { percent: 42, tokens: 60_000, contextWindow: 200_000 },
        messages: 154,
        toolCalls: 73,
      }),
    );

    expect(html).toContain("154");
    expect(html).toContain("73");
    expect(html).toContain("105,000 tok");
    expect(html).toContain("$0.45");
    expect(html).toMatch(/42(?:<!-- -->)?%/);
  });

  test("context meter is omitted until usage is known", () => {
    const html = renderToString(
      createElement(UsageStrip, { tokens: { total: 10 }, cost: 0, ctx: { percent: null } }),
    );
    expect(html).not.toContain("%");
  });
});
