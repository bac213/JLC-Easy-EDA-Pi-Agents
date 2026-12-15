/**
 * Sidebar session tree — real DOM tests.
 *
 * Reported from a live workspace: four collapsed groups, dozens of EDA
 * projects, and the active sub-session rendered nowhere. The tree must open
 * itself to the active session, keep quiet projects out of the way, and
 * remember what the user expanded.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { SIDEBAR_PREFS_KEY } from "@/lib/sidebar-tree";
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

function clearDomGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) delete g[k];
}

function installDom(seed?: Record<string, string>): Window {
  const win = new Window({ width: 1024, height: 768, url: "http://localhost:3000/" });
  // A browser keeps localStorage across reloads; a fresh happy-dom window does
  // not, so a remount test has to carry the saved value over itself.
  for (const [key, value] of Object.entries(seed ?? {})) win.localStorage.setItem(key, value);
  const g = globalThis as unknown as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) {
    g[k] = k === "window" ? win : k === "document" ? w.document : k === "navigator" ? w.navigator : w[k];
  }
  return win;
}

function session(over: Partial<SessionListItem> & { id: string }): SessionListItem {
  return {
    name: "New session",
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
    ...over,
  };
}

function project(over: Partial<ProjectInfo> & { path: string; name: string }): ProjectInfo {
  return { pinned: false, missing: false, sessionCount: 0, updatedAt: 0, ...over };
}

const PARENT = session({
  id: "p1",
  cwd: "/work/a",
  preview: "先做电源模块",
  agentRole: "orchestrator",
  updatedAt: 100,
  messageCount: 12,
});
const CHILD = session({
  id: "c1",
  name: "[脚本] T1-usb-power",
  cwd: "/work/a",
  parentSessionId: "p1",
  agentRole: "script",
  updatedAt: 200,
});
const OTHER = session({
  id: "o1",
  name: "[选型] T9",
  cwd: "/work/b",
  agentRole: "selection",
  updatedAt: 50,
});

const SESSIONS = [PARENT, CHILD, OTHER];
const PROJECTS: ProjectInfo[] = [
  project({ path: "/work/a", name: "Alpha", edaProjectUuid: "u-a", sessionCount: 2 }),
  project({ path: "/work/b", name: "Beta", edaProjectUuid: "u-b", sessionCount: 1 }),
  project({ path: "/work/c", name: "Gamma", edaProjectUuid: "u-c", isEdaCurrent: true }),
  project({ path: "/work/d", name: "Delta", edaProjectUuid: "u-d" }),
];

interface Harness {
  win: Window;
  container: HTMLElement;
  click: (el: Element) => Promise<void>;
  dispose: () => Promise<void>;
}

async function mount(activeId: string | null, opts?: { seed?: Record<string, string> }): Promise<Harness> {
  const win = installDom(opts?.seed);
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
        projects: PROJECTS,
        activeId,
        open: true,
        onClose: () => {},
        onSelect: () => {},
        onNew: () => {},
        onNewInProject: () => {},
        onNewSubSession: () => {},
        onDelete: () => {},
        onPinProject: async () => null,
        onUnpinProject: () => {},
      }),
    );
  });
  return {
    win,
    container: container as unknown as HTMLElement,
    click: async (el) => {
      await act(async () => {
        el.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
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

function buttonWith(container: HTMLElement, text: string): Element {
  const el = Array.from(container.querySelectorAll("button")).find((b) =>
    (b.textContent || "").includes(text),
  );
  if (!el) throw new Error("no button containing " + text);
  return el;
}

beforeEach(() => {
  clearDomGlobals();
});

afterEach(() => {
  clearDomGlobals();
});

describe("Sidebar session tree", () => {
  test("the active sub-session is visible without any clicking", async () => {
    const h = await mount("c1");
    try {
      expect(h.container.textContent).toContain("[脚本] T1-usb-power");
    } finally {
      await h.dispose();
    }
  });

  test("quiet projects are hidden but the open EDA project stays", async () => {
    const h = await mount("c1");
    try {
      expect(h.container.textContent).toContain("Gamma");
      expect(h.container.textContent).not.toContain("Delta");
    } finally {
      await h.dispose();
    }
  });

  test("projects with sessions sort above the quiet ones", async () => {
    const h = await mount("c1");
    try {
      const text = h.container.textContent ?? "";
      expect(text.indexOf("Alpha")).toBeLessThan(text.indexOf("Gamma"));
    } finally {
      await h.dispose();
    }
  });

  test("an untitled session shows what it said", async () => {
    const h = await mount("p1");
    try {
      expect(h.container.textContent).toContain("先做电源模块");
    } finally {
      await h.dispose();
    }
  });

  test("a folded parent still says which roles hang under it", async () => {
    const h = await mount("p1");
    try {
      expect(h.container.textContent).toContain("[脚本] T1-usb-power");
      const fold = Array.from(h.container.querySelectorAll("button")).find((b) =>
        (b.getAttribute("aria-label") || "").includes("折叠"),
      );
      expect(fold).toBeDefined();
      await h.click(fold!);
      expect(h.container.textContent).not.toContain("[脚本] T1-usb-power");
      expect(h.container.textContent).toContain("脚本");
    } finally {
      await h.dispose();
    }
  });

  test("a session row keeps its counters on one line in a narrow drawer", async () => {
    const h = await mount("c1");
    try {
      const counters = Array.from(h.container.querySelectorAll("span")).filter((el) =>
        (el.textContent || "").includes("条消息"),
      );
      expect(counters.length).toBeGreaterThan(0);
      for (const el of counters) expect(el.className).toContain("whitespace-nowrap");
    } finally {
      await h.dispose();
    }
  });

  test("what the user expanded survives a remount", async () => {
    const first = await mount(null);
    let saved: string | null = null;
    try {
      expect(first.container.textContent).not.toContain("Alpha");
      await first.click(buttonWith(first.container, "个人"));
      expect(first.container.textContent).toContain("Alpha");
      saved = first.win.localStorage.getItem(SIDEBAR_PREFS_KEY);
      expect(saved).toContain("personal");
    } finally {
      await first.dispose();
    }
    const second = await mount(null, { seed: { [SIDEBAR_PREFS_KEY]: saved ?? "" } });
    try {
      expect(second.container.textContent).toContain("Alpha");
    } finally {
      await second.dispose();
    }
  });

  test("splits each project into SCH and PCB categories and passes the chosen domain on new session", async () => {
    const pcbSession = session({
      id: "pcb1",
      name: "CODER 外围布局",
      cwd: "/work/a",
      designDomain: "pcb",
      agentRole: "pcb_layout",
      updatedAt: 300,
    });
    const createdCalls: Array<{ cwd: string; domain?: string }> = [];
    const win = installDom();
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const { createRoot } = await loadReactDom();
    const { Sidebar } = await import("@/components/Sidebar");
    let root: Root | null = null;
    try {
      await act(async () => {
        root = createRoot(container as unknown as Element);
        root.render(
          createElement(Sidebar, {
            sessions: [...SESSIONS, pcbSession],
            projects: PROJECTS,
            activeId: "pcb1",
            open: true,
            onClose: () => {},
            onSelect: () => {},
            onNew: () => {},
            onNewInProject: (cwd, domain) => createdCalls.push({ cwd, domain }),
            onNewSubSession: () => {},
            onDelete: () => {},
            onPinProject: async () => null,
            onUnpinProject: () => {},
          }),
        );
      });

      const schBox = container.querySelector('[data-domain="sch"][data-project="/work/a"]');
      const pcbBox = container.querySelector('[data-domain="pcb"][data-project="/work/a"]');
      expect(schBox).not.toBeNull();
      expect(pcbBox).not.toBeNull();
      expect(schBox?.textContent).toContain("先做电源模块");
      expect(schBox?.textContent).not.toContain("CODER 外围布局");
      expect(pcbBox?.textContent).toContain("CODER 外围布局");

      const pcbAddBtn = Array.from(pcbBox?.querySelectorAll("button") ?? []).find((b) =>
        (b.getAttribute("title") || "").includes("PCB"),
      );
      expect(pcbAddBtn).toBeDefined();
      await act(async () => {
        pcbAddBtn!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
      });
      expect(createdCalls).toEqual([{ cwd: "/work/a", domain: "pcb" }]);
    } finally {
      await act(async () => {
        root?.unmount();
      });
      try {
        await win.happyDOM.close();
      } catch {
        /* ignore */
      }
      clearDomGlobals();
    }
  });
});
