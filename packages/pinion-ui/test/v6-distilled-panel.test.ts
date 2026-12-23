import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GET } from "@/app/api/knowledge/distilled/route";
import { I18nProvider } from "@/components/I18nProvider";
import { SubcircuitsPanel } from "@/components/SubcircuitsPanel";

describe("distilled pack proxy + panel", () => {
  const realFetch = globalThis.fetch;
  const savedUrl = process.env.EDA_DAEMON_URL;
  let seen: { url: string; caller: string | null; method: string } | null = null;

  beforeEach(() => {
    process.env.EDA_DAEMON_URL = "http://127.0.0.1:59999";
    seen = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen = {
        url: String(input),
        caller: headers.get("x-eda-caller"),
        method: (init?.method ?? "GET").toUpperCase(),
      };
      return new Response(JSON.stringify({ ok: true, total: 1, items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedUrl === undefined) delete process.env.EDA_DAEMON_URL;
    else process.env.EDA_DAEMON_URL = savedUrl;
  });

  test("GET 代理把查询串透传到 daemon /api/knowledge/distilled，并以 human_ui 身份调用", async () => {
    const res = await GET(
      new Request("http://localhost/api/knowledge/distilled?collection=schemes&query=ldo&limit=5"),
    );
    expect(res.status).toBe(200);
    expect(seen?.url).toBe("http://127.0.0.1:59999/api/knowledge/distilled?collection=schemes&query=ldo&limit=5");
    expect(seen?.caller).toBe("human_ui");
    expect(seen?.method).toBe("GET");
  });

  test("守护进程离线时返回 503 + daemonOffline，不抛异常", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const res = await GET(new Request("http://localhost/api/knowledge/distilled"));
    expect(res.status).toBe(503);
    const json = (await res.json()) as { daemonOffline?: boolean };
    expect(json.daemonOffline).toBe(true);
  });

  test("SubcircuitsPanel 渲染「模块库」与「蒸馏包」两个页签", () => {
    const html = renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(SubcircuitsPanel, {})),
    );
    expect(html).toContain("蒸馏包");
    expect(html.includes("模块库") || html.includes("Modules")).toBe(true);
  });
});
