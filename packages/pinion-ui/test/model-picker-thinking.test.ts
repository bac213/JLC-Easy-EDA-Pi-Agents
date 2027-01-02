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

  test("aligns effort panel to scrolled row's visible position and bridges hover without dismissing", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const models: PiModel[] = [
      { id: "mistral-5-flash", name: "Mistral 5 Flash", provider: "mistral", reasoning: true },
      { id: "mistral-5-nano", name: "Mistral 5 Nano", provider: "mistral", reasoning: true },
      { id: "mistral-large-3", name: "Mistral Large 3", provider: "mistral", reasoning: false },
    ];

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
          thinkingLevels: ["low", "high", "max"],
          currentThinking: "low",
          onPick: () => {},
          onThinking: () => {},
        }),
      );
    });

    const trigger = doc.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const rows = Array.from(doc.querySelectorAll("[data-row]")) as HTMLElement[];
    const list = rows[0]!.parentElement!.parentElement as HTMLElement;
    const menu = list.parentElement as HTMLElement;

    // Simulate a deep-scrolled list: row offsetTop is 1800px, but visually near the top of the 340px menu.
    Object.defineProperty(menu, "offsetHeight", { value: 340, configurable: true });
    menu.getBoundingClientRect = () =>
      ({ top: 200, bottom: 540, left: 40, right: 420, width: 380, height: 340 }) as DOMRect;
    Object.defineProperty(rows[0]!, "offsetTop", { value: 1800, configurable: true });
    rows[0]!.getBoundingClientRect = () =>
      ({ top: 236, bottom: 280, left: 46, right: 404, width: 358, height: 44 }) as DOMRect;
    Object.defineProperty(rows[1]!, "offsetTop", { value: 1914, configurable: true });
    rows[1]!.getBoundingClientRect = () =>
      ({ top: 350, bottom: 394, left: 46, right: 404, width: 358, height: 44 }) as DOMRect;

    // Hover top visible scrolled row -> panel must align near the top (0px), NOT bottom (180px).
    await act(async () => {
      rows[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 340, clientY: 260 }));
    });
    const bridge = doc.querySelector("[data-effort-bridge]") as HTMLElement;
    expect(bridge).toBeTruthy();
    expect(bridge.style.top).toBe("0px");
    expect(bridge.className).toContain("pl-2");

    // Moving off the row into padding/scrollbar inside the menu must NOT close the panel.
    await act(async () => {
      rows[0]!.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: list, clientX: 412, clientY: 260 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    expect(doc.querySelector('[role="slider"]')).toBeTruthy();

    // Hover middle visible row -> panel centers vertically beside the row (~92px).
    await act(async () => {
      rows[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 300, clientY: 372 }));
    });
    expect((doc.querySelector("[data-effort-bridge]") as HTMLElement).style.top).toBe("92px");

    await act(async () => {
      root?.unmount();
    });
  });

  test("diagonal aim across a non-reasoning row keeps the effort panel open until entering the bridge", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const models: PiModel[] = [
      { id: "mistral-5-flash", name: "Mistral 5 Flash", provider: "mistral", reasoning: true },
      { id: "mistral-large-3", name: "Mistral Large 3", provider: "mistral", reasoning: false },
    ];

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
          thinkingLevels: ["low", "high", "max"],
          currentThinking: "low",
          onPick: () => {},
          onThinking: () => {},
        }),
      );
    });

    const trigger = doc.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const rows = Array.from(doc.querySelectorAll("[data-row]")) as HTMLElement[];
    const list = rows[0]!.parentElement!.parentElement as HTMLElement;
    const menu = list.parentElement as HTMLElement;
    menu.getBoundingClientRect = () =>
      ({ top: 200, bottom: 540, left: 40, right: 420, width: 380, height: 340 }) as DOMRect;
    rows[0]!.getBoundingClientRect = () =>
      ({ top: 236, bottom: 280, left: 46, right: 404, width: 358, height: 44 }) as DOMRect;

    // Open effort panel on Mistral 5 Flash and seed pointer position.
    await act(async () => {
      rows[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 340, clientY: 260 }));
      menu.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 340, clientY: 260 }));
    });

    const bridge = doc.querySelector("[data-effort-bridge]") as HTMLElement;
    const card = bridge.firstElementChild as HTMLElement;
    card.getBoundingClientRect = () =>
      ({ top: 200, bottom: 360, left: 428, right: 724, width: 296, height: 160 }) as DOMRect;

    // Move diagonally down-right across the non-reasoning row toward the effort panel.
    await act(async () => {
      rows[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 390, clientY: 290 }));
    });
    expect(doc.querySelector('[role="slider"]')).toBeTruthy();

    // Arriving on the bridge cancels the deferred hide so the slider stays open.
    await act(async () => {
      bridge.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 430, clientY: 290 }));
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    expect(doc.querySelector('[role="slider"]')).toBeTruthy();

    // Actively dragging outside the menu must not unmount the slider either.
    const slider = doc.querySelector('[role="slider"]') as HTMLElement;
    slider.getBoundingClientRect = () =>
      ({ left: 440, right: 700, top: 260, bottom: 288, width: 260, height: 28 }) as DOMRect;
    await act(async () => {
      slider.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 500 }));
      menu.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: doc.body, clientX: 760, clientY: 270 }));
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    expect(doc.querySelector('[role="slider"]')).toBeTruthy();

    await act(async () => {
      slider.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 760 }));
      root?.unmount();
    });
  });

  test("organizes multi-provider catalogs with a provider filter dropdown and collapsible provider groups", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const models: PiModel[] = [
      { id: "MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash", provider: "minimax-cn-coding-plan" },
      { id: "DeepSeek-Flash", name: "DeepSeek V4.1 Flash", provider: "minimax-cn-coding-plan" },
      { id: "MiniMax-M4", name: "MiniMax-M4", provider: "minimax-cn-coding-plan" },
      { id: "xai/grok-4.7", name: "Grok 4.7 (Vertex global)", provider: "vertex-xai" },
      { id: "google/gemma-4-26b", name: "Gemma 4 26B", provider: "vertex-google-maas" },
      { id: "deepseek-v4.1-flash", name: "DeepSeek Flash", provider: "opencode-go" },
      { id: "qwen3.8-max", name: "Qwen3.8 Max", provider: "opencode-go" },
      { id: "kimi-k2.5", name: "Kimi K2.5", provider: "opencode-go" },
      { id: "glm-5", name: "GLM-5", provider: "opencode-go" },
    ];
    const picked: PiModel[] = [];

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(ModelPicker, {
          models,
          current: models[1], // DeepSeek-Flash under minimax-cn-coding-plan
          thinkingLevels: ["off", "low", "high"],
          onPick: (m) => picked.push(m),
        }),
      );
    });

    const trigger = doc.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    // Smart default on large multi-provider catalog (>8 models): only active provider is expanded
    const minimaxHeader = doc.querySelector('[data-provider-header="minimax-cn-coding-plan"]') as HTMLButtonElement;
    const xaiHeader = doc.querySelector('[data-provider-header="vertex-xai"]') as HTMLButtonElement;
    const opencodeHeader = doc.querySelector('[data-provider-header="opencode-go"]') as HTMLButtonElement;
    expect(minimaxHeader.getAttribute("aria-expanded")).toBe("true");
    expect(xaiHeader.getAttribute("aria-expanded")).toBe("false");
    expect(opencodeHeader.getAttribute("aria-expanded")).toBe("false");
    expect(doc.querySelectorAll("[data-row]").length).toBe(3);

    // Click collapsed provider header to expand it in place
    await act(async () => {
      xaiHeader.click();
    });
    expect(xaiHeader.getAttribute("aria-expanded")).toBe("true");
    expect(doc.body.textContent).toContain("Grok 4.7 (Vertex global)");
    expect(doc.querySelectorAll("[data-row]").length).toBe(4);

    // Use top Provider Filter dropdown to jump directly to opencode-go
    const filterTrigger = doc.querySelector("[data-provider-filter-trigger]") as HTMLButtonElement;
    expect(filterTrigger).toBeTruthy();
    await act(async () => {
      filterTrigger.click();
    });
    const filterMenu = doc.querySelector("[data-provider-filter-menu]") as HTMLElement;
    expect(filterMenu).toBeTruthy();
    const opencodeOpt = doc.querySelector('[data-provider-option="opencode-go"]') as HTMLButtonElement;
    expect(opencodeOpt).toBeTruthy();
    await act(async () => {
      opencodeOpt.click();
    });
    // Only opencode-go's 4 models are visible and auto-expanded
    expect(doc.querySelectorAll("[data-row]").length).toBe(4);
    expect(doc.body.textContent).toContain("Qwen3.8 Max");
    expect(doc.querySelector('[data-provider-header="vertex-xai"]')).toBeNull();

    // Clear provider filter back to All Providers
    const clearBtn = doc.querySelector("[data-provider-filter-clear]") as HTMLButtonElement;
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn.click();
    });
    expect(doc.querySelector('[data-provider-header="vertex-xai"]')).toBeTruthy();

    // Expand all / Collapse all toggle
    const expandAllBtn = doc.querySelector("[data-provider-expand-all]") as HTMLButtonElement;
    await act(async () => {
      expandAllBtn.click();
    });
    expect(doc.querySelectorAll("[data-row]").length).toBe(9);
    await act(async () => {
      (doc.querySelector("[data-provider-expand-all]") as HTMLButtonElement).click();
    });
    expect(doc.querySelectorAll("[data-row]").length).toBe(0);

    // Expand vertex-xai and pick Grok 4.7
    await act(async () => {
      (doc.querySelector('[data-provider-header="vertex-xai"]') as HTMLButtonElement).click();
    });
    const grokBtn = Array.from(doc.querySelectorAll("[data-row] button")).find((b) =>
      (b.textContent ?? "").includes("Grok 4.7"),
    ) as HTMLButtonElement;
    expect(grokBtn).toBeTruthy();
    await act(async () => {
      grokBtn.click();
    });
    expect(picked.map((m) => m.id)).toEqual(["xai/grok-4.7"]);

    await act(async () => {
      root?.unmount();
    });
  });
});
