/**
 * Regression tests for Settings -> Subscriptions live usage panel & /api/pi/usage.
 *
 * Previously, `SettingsModal` re-triggered `loadUsage(false)` in a `useEffect`
 * whenever `usageBlocks.length === 0 && !usageLoading`, causing an infinite
 * request and layout-twitching loop whenever `/api/pi/usage` failed or returned
 * an empty block list (and the same bug existed for `/api/pi/catalog`).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { SettingsModal } from "@/components/SettingsModal";
import { GET as getPiUsage } from "@/app/api/pi/usage/route";
import { loadReactDom } from "./helpers/dom";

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

function authResponse(): Response {
  return new Response(
    JSON.stringify({
      piHome: "/tmp/pi-home",
      credentials: [],
      customProviders: [],
      envPresent: {},
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function waitTicks(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("SettingsModal live subscription usage", () => {
  test("does not enter an infinite refetch loop when /api/pi/usage fails", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const usageUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/pi/auth")) return authResponse();
      if (url.startsWith("/api/pi/usage")) {
        usageUrls.push(url);
        return new Response(
          JSON.stringify({ ok: false, error: "pi-usage-meters missing" }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(SettingsModal, {
          initialSection: "subscriptions",
          onClose: () => {},
        }),
      );
    });
    await waitTicks(80);

    expect(usageUrls).toEqual(["/api/pi/usage"]);
    const text = doc.body.textContent ?? "";
    expect(text).toContain("pi-usage-meters missing");
    expect(text).not.toContain("正在查询各订阅剩余额度");

    const refreshBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("刷新用量"),
    );
    expect(refreshBtn).toBeTruthy();
    await act(async () => {
      refreshBtn!.click();
    });
    await waitTicks(60);

    expect(usageUrls).toEqual(["/api/pi/usage", "/api/pi/usage?refresh=1"]);

    await act(async () => {
      root?.unmount();
    });
  });

  test("does not enter an infinite refetch loop when /api/pi/usage returns empty blocks", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    let usageCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/pi/auth")) return authResponse();
      if (url.startsWith("/api/pi/usage")) {
        usageCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            fetchedAt: "2026-12-24T10:00:00.000Z",
            blocks: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(SettingsModal, {
          initialSection: "subscriptions",
          onClose: () => {},
        }),
      );
    });
    await waitTicks(80);

    expect(usageCalls).toBe(1);
    const text = doc.body.textContent ?? "";
    expect(text).toContain("暂未检测到可查询额度的订阅账号");
    expect(text).not.toContain("正在查询各订阅剩余额度");

    await act(async () => {
      root?.unmount();
    });
  });

  test("renders healthy meter blocks and preserves non-header first lines", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/pi/auth")) return authResponse();
      if (url.startsWith("/api/pi/usage")) {
        return new Response(
          JSON.stringify({
            ok: true,
            fetchedAt: "2026-12-24T10:00:00.000Z",
            blocks: [
              {
                name: "Codex",
                status: "ok",
                lines: ["Codex (Plus)", "5h ████░░░░░░ 40% reset 2h"],
              },
              {
                name: "Google AI Ultra",
                status: "ok",
                lines: [
                  "状态: 已授权 · 共享月度额度",
                  "Access Token 刷新点: 2026/12/25",
                ],
                hint: "Google 官方未开放剩余额度百分比查询接口",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(SettingsModal, {
          initialSection: "subscriptions",
          onClose: () => {},
        }),
      );
    });
    await waitTicks(40);

    const text = doc.body.textContent ?? "";
    expect(text).toContain("5h ████░░░░░░ 40% reset 2h");
    expect(text).not.toContain("Codex (Plus)");
    expect(text).toContain("状态: 已授权 · 共享月度额度");
    expect(text).toContain("Access Token 刷新点: 2026/12/25");
    expect(text).toContain("Google 官方未开放剩余额度百分比查询接口");

    await act(async () => {
      root?.unmount();
    });
  });

  test("does not enter an infinite refetch loop when /api/pi/catalog fails", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    let catalogCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/pi/auth")) return authResponse();
      if (url.startsWith("/api/pi/catalog")) {
        catalogCalls += 1;
        return new Response(JSON.stringify({ error: "models.dev unreachable" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(SettingsModal, {
          initialSection: "models",
          onClose: () => {},
        }),
      );
    });
    await waitTicks(30);

    const catalogTab = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("models.dev"),
    );
    expect(catalogTab).toBeTruthy();
    await act(async () => {
      catalogTab!.click();
    });
    await waitTicks(80);

    expect(catalogCalls).toBe(1);
    expect(doc.body.textContent ?? "").toContain("models.dev unreachable");

    await act(async () => {
      root?.unmount();
    });
  });
});

describe("/api/pi/usage route", () => {
  test("loads pi-usage-meters dynamically and returns structured blocks without error", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pinion-usage-test-"));
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const prevEdaPiHome = process.env.EDA_PI_HOME;
    process.env.PI_CODING_AGENT_DIR = tmpDir;
    delete process.env.EDA_PI_HOME;

    try {
      await fs.writeFile(
        path.join(tmpDir, "auth.json"),
        JSON.stringify({
          "google-ai-ultra": {
            type: "oauth",
            access: "test-token",
            expires: Date.parse("2026-12-25T00:00:00.000Z"),
          },
        }),
        "utf8",
      );
      await fs.writeFile(path.join(tmpDir, "models.json"), JSON.stringify({ providers: {} }), "utf8");

      const res = await getPiUsage(new Request("http://localhost:3000/api/pi/usage?refresh=1"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        fetchedAt?: string;
        blocks?: Array<{ name: string; status?: string; lines: string[] }>;
      };
      expect(body.ok).toBe(true);
      expect(typeof body.fetchedAt).toBe("string");
      expect(Array.isArray(body.blocks)).toBe(true);
      const googleBlock = body.blocks?.find((b) => b.name === "Google AI Ultra");
      expect(googleBlock?.status).toBe("ok");
      expect(googleBlock?.lines.length).toBeGreaterThanOrEqual(2);
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      if (prevEdaPiHome === undefined) delete process.env.EDA_PI_HOME;
      else process.env.EDA_PI_HOME = prevEdaPiHome;
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
