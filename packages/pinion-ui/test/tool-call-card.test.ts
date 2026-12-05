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

async function mount(initial: AgentMessage | null): Promise<Harness> {
  const win = installDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const { createRoot } = await loadReactDom();
  const { ToolCallCard } = await import("@/components/ToolCallCard");
  let root: Root | null = null;
  const render = (next: AgentMessage | null) =>
    createElement(ToolCallCard, { call: CALL, result: next, defaultOpen: false });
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
});
