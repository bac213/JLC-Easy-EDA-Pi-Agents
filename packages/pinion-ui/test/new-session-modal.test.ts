/**
 * New-session dialog name field: editable, but it starts from
 * "role-workspace" so the common case needs no typing. Picking another role
 * keeps the default in sync — until the user types, after which their text
 * must survive further role changes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { loadReactDom } from "./helpers/dom";
import { Window } from "happy-dom";
import { NewSessionModal } from "@/components/NewSessionModal";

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

describe("NewSessionModal name", () => {
  test("defaults to role-workspace and follows the role until the user types", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    // The dialog reads the per-role model defaults; nothing to configure here.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: { roleModels: {} } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(NewSessionModal, {
          defaultCwd: "E:/rwkk",
          workspaceName: "STM32温湿度显示",
          onClose: () => {},
          onCreated: () => {},
        }),
      );
    });

    const nameInput = () => doc.querySelector("#new-session-name") as HTMLInputElement;
    const pickRole = async (label: string) => {
      await act(async () => {
        const trigger = Array.from(doc.querySelectorAll("button")).find(
          (b) => b.getAttribute("aria-expanded") !== null,
        );
        trigger?.click();
      });
      await act(async () => {
        const option = Array.from(doc.querySelectorAll("button")).find((b) =>
          (b.textContent ?? "").startsWith(label),
        );
        option?.click();
      });
    };

    expect(nameInput().value).toBe("编排-STM32温湿度显示");

    await pickRole("选型");
    expect(nameInput().value).toBe("选型-STM32温湿度显示");

    // Typing takes over: from here on the text is the user's.
    await act(async () => {
      const el = nameInput();
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      setter?.call(el, "电源模块评审");
      el.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
    expect(nameInput().value).toBe("电源模块评审");

    await pickRole("脚本");
    expect(nameInput().value).toBe("电源模块评审");

    await act(async () => {
      root?.unmount();
    });
  });

  test("switches between SCH and PCB domains, updates default role name, and submits designDomain", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    const posted: unknown[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes("/api/sessions")) {
        posted.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({ ok: true, data: { session: { id: "pcb-s1" } } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: { roleModels: {} } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const createdIds: string[] = [];

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(NewSessionModal, {
          defaultCwd: "E:/rwkk",
          workspaceName: "CODER主板",
          onClose: () => {},
          onCreated: (id) => createdIds.push(id),
        }),
      );
    });

    const nameInput = () => doc.querySelector("#new-session-name") as HTMLInputElement;
    expect(nameInput().value).toBe("编排-CODER主板");

    // Switch domain to PCB
    await act(async () => {
      const pcbBtn = Array.from(
        doc.querySelectorAll<HTMLButtonElement>('[data-testid="domain-switcher"] button'),
      ).find((b) => (b.textContent ?? "").includes("PCB"));
      pcbBtn?.click();
    });
    expect(nameInput().value).toBe("PCB 编排-CODER主板");

    // Pick purified PCB Signoff Review role and verify label + hint
    await act(async () => {
      const trigger = Array.from(doc.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-expanded") !== null,
      );
      trigger?.click();
    });
    const reviewOption = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").startsWith("PCB 终审签收"),
    );
    expect(reviewOption).toBeTruthy();
    expect(reviewOption?.textContent).toContain("严禁微操");
    await act(async () => {
      reviewOption?.click();
    });
    expect(nameInput().value).toBe("PCB 终审签收-CODER主板");

    // Pick PCB Layout role
    await act(async () => {
      const trigger = Array.from(doc.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-expanded") !== null,
      );
      trigger?.click();
    });
    await act(async () => {
      const option = Array.from(doc.querySelectorAll("button")).find((b) =>
        (b.textContent ?? "").startsWith("PCB 局部布局"),
      );
      option?.click();
    });
    expect(nameInput().value).toBe("PCB 局部布局-CODER主板");

    // Submit and verify payload carries designDomain: "pcb"
    await act(async () => {
      const submitBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        (b.textContent ?? "").includes("启动会话"),
      );
      submitBtn?.click();
    });
    expect(createdIds).toEqual(["pcb-s1"]);
    expect(posted).toEqual([
      {
        name: "PCB 局部布局-CODER主板",
        cwd: "E:/rwkk",
        parentSessionId: null,
        designDomain: "pcb",
        agentRole: "pcb_layout",
      },
    ]);

    await act(async () => {
      root?.unmount();
    });
  });
});
