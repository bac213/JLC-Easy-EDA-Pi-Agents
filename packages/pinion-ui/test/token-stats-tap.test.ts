/**
 * Touch interaction regression for the token chip.
 *
 * On iOS Safari a tap does not focus a <button>, so the hover/focus-only
 * popover opened but could never be dismissed. Tapping the chip must open the
 * breakdown and a pointerdown anywhere outside must close it again — the exact
 * path a phone user takes. happy-dom + createRoot mirrors the hydration test's
 * mobile simulation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { loadReactDom } from "./helpers/dom";
import { Window } from "happy-dom";
import { UsageStrip } from "@/components/TokenStats";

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
  const win = new Window({ width: 390, height: 844, url: "http://localhost:3000/" });
  const g = globalThis as unknown as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  g.window = win;
  for (const k of DOM_GLOBALS) g[k] = w[k];
  return win;
}

let activeWin: Window | null = null;

afterEach(async () => {
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
});

describe("UsageStrip tap behaviour", () => {
  test("tap opens the breakdown and an outside tap dismisses it", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(UsageStrip, {
          tokens: { input: 50_000, output: 10_000, cacheRead: 40_000, cacheWrite: 5_000, total: 105_000 },
          cost: 0.45,
        }),
      );
    });

    expect(doc.body.innerHTML).not.toContain("缓存读取");

    const button = doc.querySelector("button");
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(doc.body.innerHTML).toContain("缓存读取");
    expect(doc.body.innerHTML).toContain("40,000 tok");

    await act(async () => {
      doc.body.dispatchEvent(new win.Event("pointerdown", { bubbles: true }) as unknown as Event);
    });
    expect(doc.body.innerHTML).not.toContain("缓存读取");

    await act(async () => {
      root?.unmount();
    });
  });

  test("identical ledger values do not collide on React keys", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    // A fresh session prints "0 tok" twice (total and output); keying the
    // ledger by its text made React log a duplicate-key error.
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(" "));
    };

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    try {
      await act(async () => {
        root = reactDom.createRoot(container as unknown as Element);
        root.render(
          createElement(UsageStrip, {
            tokens: { input: 0, output: 0, total: 0 },
            cost: 0,
            messages: 0,
            toolCalls: 0,
          }),
        );
      });
    } finally {
      console.error = original;
    }

    expect(errors.filter((e) => /same key/i.test(e))).toEqual([]);
    const text = doc.querySelector("button")?.textContent ?? "";
    expect(text.match(/0 tok/g)?.length ?? 0).toBe(2);

    await act(async () => {
      root?.unmount();
    });
  });
});
