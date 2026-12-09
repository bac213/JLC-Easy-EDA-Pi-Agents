import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { ChatView } from "@/components/ChatView";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "scroll-session";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Text",
  "Comment",
  "DocumentFragment",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "PointerEvent",
  "WheelEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];

function clearDomGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) delete g[k];
  delete g.EventSource;
  delete g.fetch;
}

function json(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const SESSION = {
  id: ID,
  name: "scroll-test",
  cwd: "/tmp/scroll",
  provider: null,
  modelId: null,
  thinkingLevel: null,
  piSessionId: null,
  piSessionFile: null,
  createdAt: 1,
  updatedAt: 1,
  lastTurnMs: null,
};

const SAMPLE_MESSAGES = [
  { role: "user", content: "Inspect C2687116", timestamp: 10 },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Checking pinout and ESD topology carefully..." },
      {
        type: "toolCall",
        id: "call-1",
        name: "search_parts",
        arguments: { query: "USBLC6-2SC6" },
      },
      { type: "text", text: "Done checking." },
    ],
    timestamp: 20,
  },
  {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "search_parts",
    content: [{ type: "text", text: "C2687116 USBLC6-2SC6 SOT-23-6" }],
    timestamp: 21,
  },
];

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (cleanup) {
    await cleanup();
    cleanup = null;
  }
});

async function mountChat() {
  const win = new Window({ url: "http://localhost:3100/", width: 1280, height: 800 });
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) {
    g[k] = (win as unknown as Record<string, unknown>)[k];
  }

  let rafSeq = 1;
  let nowMs = 1000;
  const rafQueue = new Map<number, FrameRequestCallback>();
  const raf = (cb: FrameRequestCallback) => {
    const id = rafSeq++;
    rafQueue.set(id, cb);
    return id;
  };
  const caf = (id: number) => {
    rafQueue.delete(id);
  };
  g.requestAnimationFrame = raf;
  g.cancelAnimationFrame = caf;
  (win as unknown as Record<string, unknown>).requestAnimationFrame = raf;
  (win as unknown as Record<string, unknown>).cancelAnimationFrame = caf;

  g.EventSource = class {
    addEventListener() {}
    removeEventListener() {}
    close() {}
  };

  g.fetch = async (input: unknown) => {
    const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? "");
    if (url.includes(`/api/sessions/${ID}/messages`)) return json({ messages: SAMPLE_MESSAGES, live: true });
    if (url.includes(`/api/sessions/${ID}/model`)) return json({ models: [], state: null, thinkingLevels: null });
    if (url.includes(`/api/sessions/${ID}/commands`)) return json({ commands: [] });
    if (url.includes(`/api/sessions/${ID}/stats`)) return json({ state: null, stats: null, live: true });
    if (url.includes(`/api/sessions/${ID}`)) {
      return json({
        session: SESSION,
        state: null,
        stats: null,
        messages: SAMPLE_MESSAGES,
        liveError: null,
        live: true,
        dialogs: [],
      });
    }
    return json({});
  };

  const { createRoot } = await loadReactDom();
  const rawHost = win.document.createElement("div");
  win.document.body.appendChild(rawHost);
  const host = rawHost as unknown as HTMLDivElement;
  const root: Root = createRoot(host);

  await act(async () => {
    root.render(createElement(ChatView, { sessionId: ID, onRenamed: () => {}, onSessionCloned: () => {} }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  const scroller = host.querySelector(".overflow-y-auto") as unknown as HTMLElement;
  let mockScrollHeight = 5000;
  const mockClientHeight = 600;
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    get: () => mockScrollHeight,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => mockClientHeight,
  });

  const fireScroll = () => {
    scroller.dispatchEvent(new win.Event("scroll", { bubbles: false }) as unknown as Event);
  };

  const stepFrames = async (count: number, dispatchScrollEachFrame = true) => {
    for (let i = 0; i < count; i++) {
      nowMs += 16;
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      await act(async () => {
        for (const [, cb] of entries) cb(nowMs);
        if (dispatchScrollEachFrame) fireScroll();
      });
      if (rafQueue.size === 0) break;
    }
  };

  cleanup = async () => {
    await act(async () => {
      root.unmount();
    });
    await win.happyDOM.close();
    clearDomGlobals();
  };

  return {
    win,
    host,
    scroller,
    fireScroll,
    setScrollHeight: (h: number) => {
      mockScrollHeight = h;
    },
    stepFrames,
  };
}

describe("ChatView auto-scroll & scroll-to-bottom", () => {
  test("clicking scroll-to-bottom glides all the way to the exact bottom despite intermediate scroll events", async () => {
    const { win, host, scroller, fireScroll, stepFrames } = await mountChat();

    // Wait past initial snap settle window, then simulate user scrolling far upward
    await new Promise((r) => setTimeout(r, 300));
    await act(async () => {
      scroller.scrollTop = 200;
      fireScroll();
    });

    const jumpBtn = [...host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("回到底部") || (b.textContent ?? "").includes("bottom"),
    );
    expect(jumpBtn).toBeDefined();

    await act(async () => {
      jumpBtn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as MouseEvent);
    });

    // Run rAF frames while firing intermediate scroll events every frame (exact old self-cancel repro)
    await stepFrames(60, true);
    expect(scroller.scrollTop).toBe(4400);
  });

  test("wheel-up mid-glide cancels auto-scroll immediately", async () => {
    const { win, host, scroller, fireScroll, stepFrames } = await mountChat();

    await new Promise((r) => setTimeout(r, 300));
    await act(async () => {
      scroller.scrollTop = 200;
      fireScroll();
    });

    const jumpBtn = [...host.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("回到底部") || (b.textContent ?? "").includes("bottom"),
    );
    await act(async () => {
      jumpBtn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as MouseEvent);
    });

    // Advance 2 frames, then scroll wheel up
    await stepFrames(2, true);
    const midPos = scroller.scrollTop;
    expect(midPos).toBeGreaterThan(200);
    expect(midPos).toBeLessThan(4400);

    await act(async () => {
      scroller.dispatchEvent(new win.WheelEvent("wheel", { bubbles: true, deltaY: -120 }) as unknown as WheelEvent);
    });
    await stepFrames(30, true);
    expect(scroller.scrollTop).toBe(midPos);
  });

  test("expanding a thinking block or tool call smoothly glides to the new bottom", async () => {
    const { win, host, scroller, fireScroll, setScrollHeight, stepFrames } = await mountChat();

    // Start pinned at the bottom
    await new Promise((r) => setTimeout(r, 300));
    await act(async () => {
      scroller.scrollTop = 4400;
      fireScroll();
    });

    // Find the collapsed ThinkingBlock header button and click to expand
    const thinkingBtn = [...host.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-expanded") === "false" && (b.textContent ?? "").includes("Checking pinout"),
    );
    expect(thinkingBtn).toBeDefined();

    // Simulate content growing by 450px when expanded
    setScrollHeight(5450);
    await act(async () => {
      thinkingBtn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as MouseEvent);
    });

    await stepFrames(60, true);
    expect(scroller.scrollTop).toBe(4850);

    // Now expand ToolCallCard and verify it also smoothly reaches the new bottom
    const toolBtn = [...host.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-expanded") === "false" && (b.textContent ?? "").includes("search_parts"),
    );
    expect(toolBtn).toBeDefined();

    setScrollHeight(5900);
    await act(async () => {
      toolBtn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as MouseEvent);
    });

    await stepFrames(60, true);
    expect(scroller.scrollTop).toBe(5300);
  });
});
