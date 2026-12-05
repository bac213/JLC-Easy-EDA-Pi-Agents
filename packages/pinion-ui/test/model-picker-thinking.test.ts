/**
 * Model picker reasoning effort: the ladder must offer every step even when pi
 * reports a subset (xhigh/max are opt-in per model), the effort slider belongs
 * to the row the pointer is on rather than to the menu, and it must be a drag
 * bar that picks "this model, at this effort" in one gesture.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { loadReactDom } from "./helpers/dom";
import { Window } from "happy-dom";
import { ModelPicker } from "@/components/ModelPicker";
import { thinkingLabel } from "@/lib/thinking";
import type { PiModel } from "@/lib/control/types";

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
  "KeyboardEvent",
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

afterEach(async () => {
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
});

describe("ModelPicker reasoning effort", () => {
  test("pointing at a row opens the drag slider, and it picks model + effort", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const models: PiModel[] = [
      { id: "qwen3.8-max", name: "Qwen3.8 Max", provider: "opencode-go" },
      { id: "minimax-m3", name: "MiniMax-M3", provider: "opencode-go" },
    ];
    const picked: PiModel[] = [];
    const efforts: string[] = [];

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(ModelPicker, {
          models,
          current: models[0],
          // pi only reports what this model maps; the slider must still reach max.
          thinkingLevels: ["off", "low", "high"],
          currentThinking: "high",
          onPick: (m) => picked.push(m),
          onThinking: (lv) => efforts.push(lv),
        }),
      );
    });

    const trigger = doc.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    // The trigger spells the effort out instead of showing the raw id.
    expect(trigger.textContent).toContain(thinkingLabel("high", true));

    await act(async () => {
      trigger.click();
    });

    // No search box, and no effort control until a row is pointed at.
    expect(doc.querySelector("input")).toBeNull();
    expect(doc.querySelector('[role="slider"]')).toBeNull();

    const rows = Array.from(doc.querySelectorAll("[data-row]")) as HTMLElement[];
    expect(rows.length).toBe(2);
    await act(async () => {
      rows[1].dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });

    const slider = doc.querySelector('[role="slider"]') as HTMLElement;
    expect(slider).toBeTruthy();
    expect(slider.getAttribute("aria-valuenow")).toBe("4");
    expect(slider.getAttribute("aria-valuetext")).toBe(thinkingLabel("high", true));

    // Keyboard: one step up, and the row's model comes along with it.
    await act(async () => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(efforts).toEqual(["xhigh"]);
    expect(picked.map((m) => m.id)).toEqual(["minimax-m3"]);

    // Drag: press at the far right, sweep back to the middle.
    const track = doc.querySelector('[role="slider"]') as HTMLElement;
    track.getBoundingClientRect = () =>
      ({ left: 0, right: 100, top: 0, bottom: 10, width: 100, height: 10 }) as DOMRect;
    await act(async () => {
      track.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 100 }));
    });
    await act(async () => {
      track.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 50 }));
    });
    await act(async () => {
      track.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    });
    expect(efforts).toEqual(["xhigh", "max", "medium"]);
    // One gesture, one model switch.
    expect(picked.map((m) => m.id)).toEqual(["minimax-m3"]);

    await act(async () => {
      root?.unmount();
    });
  });
});
