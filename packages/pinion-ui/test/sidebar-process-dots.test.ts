/**
 * Process dots on session rows (real DOM).
 *
 * The SSR-era assertions in sidebar-process-state.test.ts predate two things:
 * the tree now starts collapsed until a session is active, and the labels
 * come from i18n (zh-CN by default). This file keeps the indicator covered
 * the way the sidebar actually runs: mounted, with an active session.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import type { ProjectInfo, SessionListItem } from "@/lib/control/types";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLButtonElement",
  "HTMLInputElement",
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

const WORKING = "代理正在运行";
const IDLE = "pi 进程已挂载（空闲，发送消息立即唤醒）";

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

const PROJECT: ProjectInfo = {
  path: "/work/a",
  name: "Alpha",
  pinned: false,
  missing: false,
  sessionCount: 3,
  updatedAt: 1,
};

function session(id: string, name: string): SessionListItem {
  return {
    id,
    name,
    cwd: "/work/a",
    provider: null,
    modelId: null,
    thinkingLevel: null,
    piSessionId: null,
    piSessionFile: null,
    createdAt: 0,
    updatedAt: 0,
    lastTurnMs: null,
    preview: null,
    messageCount: 0,
  };
}

const SESSIONS = [session("a", "Work session"), session("b", "Idle session"), session("c", "No process")];

async function render(processStates: Record<string, "working" | "idle">): Promise<{
  win: Window;
  container: HTMLElement;
  dispose: () => Promise<void>;
}> {
  const win = installDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const { createRoot } = await loadReactDom();
  const { Sidebar } = await import("@/components/Sidebar");
  let root: Root | null = null;
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(
      createElement(Sidebar, {
        sessions: SESSIONS,
        projects: [PROJECT],
        activeId: "a",
        open: true,
        processStates,
        onClose: () => {},
        onSelect: () => {},
        onNew: () => {},
        onNewInProject: () => {},
        onDelete: () => {},
        onPinProject: async () => null,
        onUnpinProject: () => {},
      }),
    );
  });
  return {
    win,
    container: container as unknown as HTMLElement,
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

function rowFor(container: HTMLElement, name: string): Element {
  const row = Array.from(container.querySelectorAll('div[class*="group/s"]')).find((el) =>
    (el.textContent || "").includes(name),
  );
  if (!row) throw new Error("no session row for " + name);
  return row;
}

function dots(row: Element): string[] {
  return Array.from(row.querySelectorAll('[role="img"]')).map((el) => el.getAttribute("aria-label") || "");
}

beforeEach(() => {
  clearDomGlobals();
});

afterEach(() => {
  clearDomGlobals();
});

describe("Sidebar process indicators", () => {
  test("a working agent and an attached-but-idle process get different dots", async () => {
    const h = await render({ a: "working", b: "idle" });
    try {
      expect(dots(rowFor(h.container, "Work session"))).toEqual([WORKING]);
      expect(dots(rowFor(h.container, "Idle session"))).toEqual([IDLE]);
      expect(dots(rowFor(h.container, "No process"))).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  test("no indicators at all when nothing is attached", async () => {
    const h = await render({});
    try {
      expect(h.container.querySelectorAll('[role="img"]').length).toBe(0);
    } finally {
      await h.dispose();
    }
  });
});
