/**
 * Settings → Agent models: the role cards must list the models the API
 * returns. The route answers with the `{ ok, data }` envelope like every
 * other route, and reading the fields off the top level used to leave every
 * role picker empty.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { loadReactDom } from "./helpers/dom";
import { Window } from "happy-dom";
import { AgentModelsSection } from "@/components/AgentModelsSection";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];

function clearDomGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) delete g[k];
}

function installDom(): Window {
  const win = new Window({ width: 1280, height: 900, url: "http://localhost:3000/" });
  const g = globalThis as unknown as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  g.window = win;
  for (const k of DOM_GLOBALS) g[k] = w[k];
  return win;
}

let activeWin: Window | null = null;
const originalFetch = globalThis.fetch;

afterEach(async () => {
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
  globalThis.fetch = originalFetch;
});

describe("AgentModelsSection", () => {
  test("role pickers list the models from the API envelope", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            roleModels: {},
            availableModels: [
              { provider: "opencode-go", id: "qwen3.8-max", name: "Qwen3.8 Max" },
              { provider: "minimax-cn-coding-plan", id: "minimax-m3", name: "MiniMax-M3" },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(createElement(AgentModelsSection, { isZh: true, onFeedback: () => {} }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const trigger = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-haspopup") === "listbox",
    );
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
    });

    const text = doc.body.textContent ?? "";
    expect(text).toContain("Qwen3.8 Max");
    expect(text).toContain("MiniMax-M3");
    expect(text).toContain("恢复默认（留空）");
    expect(text).toContain("PCB 交接建档");
    expect(text).toContain("PCB 整板规划");
    expect(text).toContain("PCB 局部布局");
    expect(text).toContain("PCB 终审调优");
    expect(text).toContain("绝不回退原理图脚本");

    await act(async () => {
      root?.unmount();
    });
  });
});
