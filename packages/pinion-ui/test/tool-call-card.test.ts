/**
 * Tool call card — image results, in-page preview, truncation notice.
 *
 * A rendered schematic is the one tool result worth looking at, and it used to
 * be buried: the card started collapsed and the image only opened through a
 * `target="_blank"` link to a data: URL, which Chromium refuses to navigate.
 * The card now opens itself when a result carries an image, previews it in
 * page, and says so when the cache had to shrink the result.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { MESSAGE_TRUNCATED_FLAG, type AgentMessage, type ToolCallContent } from "@/lib/control/types";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const DOM_GLOBALS = [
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

function clearDomGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) delete g[k];
}

function installDom(): Window {
  const win = new Window({ width: 1024, height: 768, url: "http://localhost:3000/" });
  const g = globalThis as unknown as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) {
    g[k] = k === "window" ? win : k === "document" ? w.document : k === "navigator" ? w.navigator : w[k];
  }
  return win;
}

const CALL: ToolCallContent = {
  type: "toolCall",
  id: "c1",
  name: "eda_render_schematic",
  arguments: { page: "P1", mode: "full" },
};

function result(content: unknown[], extra: Record<string, unknown> = {}): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "c1",
    toolName: CALL.name,
    content,
    timestamp: 1,
    ...extra,
  } as unknown as AgentMessage;
}

const IMAGE_RESULT = result([
  { type: "text", text: '{"ok":true,"page":"P1"}' },
  { type: "image", data: "AAAA", mimeType: "image/png" },
]);

const TEXT_RESULT = result([{ type: "text", text: "total 4" }]);

interface Harness {
  win: Window;
  container: HTMLElement;
  rerender: (next: AgentMessage | null) => Promise<void>;
  click: (el: Element) => Promise<void>;
  pressEscape: () => Promise<void>;
  dispose: () => Promise<void>;
}

async function mount(
  initial: AgentMessage | null,
  callOverride: ToolCallContent = CALL,
  defaultOpen = false,
  liveText?: string,
): Promise<Harness> {
  const win = installDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const { createRoot } = await loadReactDom();
  const { ToolCallCard } = await import("@/components/ToolCallCard");
  let root: Root | null = null;
  const render = (next: AgentMessage | null) =>
    createElement(ToolCallCard, { call: callOverride, result: next, defaultOpen, liveText });
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(render(initial));
  });

  return {
    win,
    container: container as unknown as HTMLElement,
    rerender: async (next) => {
      await act(async () => {
        root?.render(render(next));
      });
    },
    click: async (el) => {
      await act(async () => {
        el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
      });
    },
    pressEscape: async () => {
      await act(async () => {
        (win.document as unknown as Document).dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
        );
      });
    },
    dispose: async () => {
      await act(async () => {
        root?.unmount();
      });
      try {
        await win.happyDOM.close();
      } catch {
        /* ignore */
      }
      clearDomGlobals();
    },
  };
}

function headerButton(container: HTMLElement): Element {
  const el = container.querySelector("button[aria-expanded]");
  if (!el) throw new Error("no tool card header button");
  return el;
}

beforeEach(() => {
  clearDomGlobals();
});

afterEach(() => {
  clearDomGlobals();
});

describe("ToolCallCard", () => {
  test("an image result is visible without expanding the card", async () => {
    const h = await mount(IMAGE_RESULT);
    try {
      expect(h.container.querySelector("img")).not.toBeNull();
    } finally {
      await h.dispose();
    }
  });

  test("a text-only result stays collapsed until the header is clicked", async () => {
    const h = await mount(TEXT_RESULT);
    try {
      expect(h.container.querySelector("pre")).toBeNull();
      await h.click(headerButton(h.container));
      expect(h.container.textContent).toContain("total 4");
    } finally {
      await h.dispose();
    }
  });

  test("an image arriving later still opens the card", async () => {
    const h = await mount(TEXT_RESULT);
    try {
      expect(h.container.querySelector("img")).toBeNull();
      await h.rerender(IMAGE_RESULT);
      expect(h.container.querySelector("img")).not.toBeNull();
    } finally {
      await h.dispose();
    }
  });

  test("clicking the image opens an in-page preview and Escape closes it", async () => {
    const h = await mount(IMAGE_RESULT);
    try {
      const img = h.container.querySelector("img");
      expect(img).not.toBeNull();
      expect(h.container.querySelector('[role="dialog"]')).toBeNull();
      await h.click(img!);
      const dialog = h.container.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.querySelector("img")).not.toBeNull();
      await h.pressEscape();
      expect(h.container.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  test("collapsing the card by hand keeps it collapsed", async () => {
    const h = await mount(IMAGE_RESULT);
    try {
      expect(h.container.querySelector("img")).not.toBeNull();
      await h.click(headerButton(h.container));
      expect(h.container.querySelector("img")).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  test("a result the cache had to shrink says so", async () => {
    const h = await mount(
      result([{ type: "text", text: "partial" }], { [MESSAGE_TRUNCATED_FLAG]: true }),
    );
    try {
      await h.click(headerButton(h.container));
      expect(h.container.textContent).toContain("输出过大");
    } finally {
      await h.dispose();
    }
  });

  test("P1-11: PCB result > 6000 chars still renders PcbChatToolCard, image preview, and offload badge", async () => {
    const pcbCall: ToolCallContent = {
      type: "toolCall",
      id: "pcb-big",
      name: "eda_pcb_inspect_selection",
      arguments: {},
    };
    const bigPayload = JSON.stringify({
      ok: true,
      anchor: { ref: "CODER", name: "AK5552VN" },
      workbench_url: "/pcb-layout?session=s1&proposal=p1",
      metrics: { moveCount: 30, maxMm: 7.22, crossings: 4 },
      degradations: [],
      moves_compact: Array.from({ length: 80 }, (_, i) => `C${i}|100nF|$2N${i}|pin1|rot90|R|xy[-8.4,-4.3]|sz[1.6,0.8]|mm4.5|extra_pad_info_padding_text`),
      _offloaded: {
        path: ".eda-agent/offload/s1/001-inspect.yaml",
        original_bytes: 28900,
        total_lines: 420,
      },
    });
    expect(bigPayload.length).toBeGreaterThan(6500);
    const bigMsg = {
      role: "toolResult",
      toolCallId: "pcb-big",
      toolName: "eda_pcb_inspect_selection",
      content: [
        { type: "text", text: bigPayload },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
      timestamp: 2,
    } as unknown as AgentMessage;

    const h = await mount(bigMsg, pcbCall);
    try {
      expect(h.container.textContent).toContain("Stage 3 · 局部体检");
      expect(h.container.textContent).toContain("CODER");
      expect(h.container.textContent).toContain("完整明细已卸载至 .eda-agent/offload/s1/001-inspect.yaml");
      expect(h.container.querySelector("img")).not.toBeNull();
      // Raw <pre> still truncates display at 6000 chars
      expect(h.container.textContent).toContain("…(truncated)");
    } finally {
      await h.dispose();
    }
  });

  test("P1-11: malformed PCB JSON falls back to generic image and text instead of hiding preview", async () => {
    const pcbCall: ToolCallContent = {
      type: "toolCall",
      id: "pcb-bad",
      name: "eda_pcb_trial_edit",
      arguments: {},
    };
    const badMsg = {
      role: "toolResult",
      toolCallId: "pcb-bad",
      toolName: "eda_pcb_trial_edit",
      content: [
        { type: "text", text: '{"ok":true,"broken_json": ' },
        { type: "image", data: "BBBB", mimeType: "image/png" },
      ],
      timestamp: 3,
    } as unknown as AgentMessage;

    const h = await mount(badMsg, pcbCall);
    try {
      expect(h.container.querySelector("img")).not.toBeNull();
      expect(h.container.textContent).toContain("broken_json");
    } finally {
      await h.dispose();
    }
  });

  test("P1-11: non-PCB tool > 6000 chars still renders _offloaded pill", async () => {
    const netCall: ToolCallContent = {
      type: "toolCall",
      id: "net-big",
      name: "eda_query",
      arguments: {},
    };
    const bigPayload = JSON.stringify({
      ok: true,
      method: "sch.getAll",
      sample: ["x".repeat(6500)],
      _offloaded: {
        path: ".eda-agent/offload/s1/002-eda_query.yaml",
        original_bytes: 32000,
        total_lines: 500,
      },
    });
    expect(bigPayload.length).toBeGreaterThan(6500);
    const bigMsg = {
      role: "toolResult",
      toolCallId: "net-big",
      toolName: "eda_query",
      content: [{ type: "text", text: bigPayload }],
      timestamp: 4,
    } as unknown as AgentMessage;

    const h = await mount(bigMsg, netCall, true);
    try {
      expect(h.container.textContent).toContain("上下文卸载 → .eda-agent/offload/s1/002-eda_query.yaml");
    } finally {
      await h.dispose();
    }
  });

  test("P2-R4: multi-text-block result with structuredContent offload renders offload pill and final result overrides stale liveText", async () => {
    const mcpCall: ToolCallContent = {
      type: "toolCall",
      id: "mcp-multi",
      name: "mcp__custom__query",
      arguments: {},
    };
    const multiMsg = {
      role: "toolResult",
      toolCallId: "mcp-multi",
      toolName: "mcp__custom__query",
      content: [
        { type: "text", text: "ok" },
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            _structured_content_offloaded: true,
            _offloaded: {
              path: ".eda-agent/offload/s1/003-structured.yaml",
              original_bytes: 14200,
              total_lines: 260,
            },
          }),
        },
      ],
      timestamp: 5,
    } as unknown as AgentMessage;

    // Pass stale liveText alongside finalized result to confirm finalized result wins
    const h = await mount(multiMsg, mcpCall, true, "stale streaming text without offload receipt");
    try {
      expect(h.container.textContent).toContain("上下文卸载 → .eda-agent/offload/s1/003-structured.yaml");
      expect(h.container.textContent).not.toContain("stale streaming text");
    } finally {
      await h.dispose();
    }
  });
});
