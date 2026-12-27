/**
 * Unit tests for the upgraded Web Search settings experience:
 * 1. `/api/settings/tools` route persistence, masking, inherited detection,
 *    untouched-section preservation, and `/api/web/search` proxy verification.
 * 2. `ToolsSettingsSection` happy-dom interaction: 3-tab segmented search panel,
 *    pipeline chip navigation, inherited badges, quick hardware test presets
 *    (`芯片手册` / `淘宝模块`), inline single-engine `试搜`, and rich preview cards.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import { Window } from "happy-dom";
import { GET, POST, PUT } from "@/app/api/settings/tools/route";
import { I18nProvider } from "@/components/I18nProvider";
import { ToolsSettingsSection } from "@/components/ToolsSettingsSection";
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
  "KeyboardEvent",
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR",
  "EDA_DAEMON_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "SERPER_API_KEY",
  "BOCHA_API_KEY",
  "ZHIPU_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "TAVILY_API_KEY",
  "SEARXNG_URL",
  "DEEPSEEK_API_KEY",
  "JINA_API_KEY",
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

const tempDirs: string[] = [];
const liveServers: Array<ReturnType<typeof Bun.serve>> = [];
let activeWin: Window | null = null;
const originalFetch = globalThis.fetch;

function resetEnv(): void {
  for (const k of ENV_KEYS) {
    const v = savedEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function clearSearchEnvVars(): void {
  for (const k of ENV_KEYS) {
    if (k !== "PI_CODING_AGENT_DIR" && k !== "EDA_DAEMON_URL") {
      delete process.env[k];
    }
  }
}

function makeTempPiHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-tools-search-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
  globalThis.fetch = originalFetch;
  resetEnv();
  while (liveServers.length > 0) {
    liveServers.pop()?.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
});

describe("/api/settings/tools search config contract & test_search route", () => {
  test("persists, masks, clears new search fields and detects inherited keys while preserving untouched sections", async () => {
    clearSearchEnvVars();
    const piHome = makeTempPiHome();
    process.env.PI_CODING_AGENT_DIR = piHome;
    process.env.SERPER_API_KEY = "env-serper-1234";
    process.env.BOCHA_API_KEY = "env-bocha-5678";
    process.env.JINA_API_KEY = "env-jina-9999";

    const cfgPath = path.join(piHome, "tools-config.json");
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          memory: { enabled: true, maxVectorSpaces: 2 },
          neural: { enabled: true, device: "auto" },
          customExtensionSection: { keep: "yes" },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(piHome, "models.json"),
      `${JSON.stringify(
        {
          providers: {
            google: {
              apiKey: "AIzaInheritedGoogleKey1234",
              baseUrl: "https://relay.example.com/google/",
            },
            zhipu: {
              apiKey: "zhipu-inherited-key-5678",
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    // 1. Initial GET defaults & inherited checks
    const getRes = await GET();
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      ok: boolean;
      data: {
        config: { search: Record<string, unknown> };
        inherited: Record<string, unknown>;
      };
    };
    expect(getJson.ok).toBe(true);
    expect(getJson.data.config.search).toMatchObject({
      provider: "auto",
      enabledEngines: ["gemini_grounding", "bocha", "zhipu", "serper", "bing", "duckduckgo", "sogou", "baidu"],
      geminiBaseUrl: "",
      geminiModel: "gemini-2.5-flash",
      hasGeminiApiKey: false,
      geminiApiKeyPreview: "",
      hasSerperApiKey: false,
      hasBochaApiKey: false,
      hasZhipuApiKey: false,
      zhipuSearchEngine: "search_pro",
      jinaReaderEnabled: true,
      hasJinaApiKey: false,
    });
    expect(getJson.data.inherited).toMatchObject({
      geminiKey: true,
      geminiBaseUrl: "https://relay.example.com/google",
      serperEnv: true,
      bochaEnv: true,
      zhipuKey: true,
      jinaEnv: true,
    });

    // 2. PUT all new search fields & verify masking + persistence
    const putRes = await PUT(
      new Request("http://localhost/api/settings/tools", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          search: {
            provider: "gemini_grounding",
            enabledEngines: ["bocha", "gemini_grounding", "bing"],
            geminiApiKey: "AIzaSySecretGeminiKey9876",
            geminiBaseUrl: "https://my-proxy.example.com/gemini",
            geminiModel: "gemini-2.5-pro",
            serperApiKey: "serper-secret-key-8888",
            bochaApiKey: "bocha-secret-key-7777",
            zhipuApiKey: "zhipu-override-key-6666",
            zhipuSearchEngine: "search_std",
            jinaReaderEnabled: false,
            jinaApiKey: "jina_secret_key_5555",
          },
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      ok: boolean;
      data: { config: { search: Record<string, unknown> } };
    };
    expect(putJson.ok).toBe(true);
    const sView = putJson.data.config.search;
    expect(sView.provider).toBe("gemini_grounding");
    expect(sView.enabledEngines).toEqual(["bocha", "gemini_grounding", "bing"]);
    expect(sView.hasCustomEnabledEngines).toBe(true);
    expect(sView.geminiBaseUrl).toBe("https://my-proxy.example.com/gemini");
    expect(sView.geminiModel).toBe("gemini-2.5-pro");
    expect(sView.hasGeminiApiKey).toBe(true);
    expect(sView.geminiApiKeyPreview).toBe("AIza••••9876");
    expect(sView.hasSerperApiKey).toBe(true);
    expect(sView.serperApiKeyPreview).toBe("serp••••8888");
    expect(sView.hasBochaApiKey).toBe(true);
    expect(sView.bochaApiKeyPreview).toBe("boch••••7777");
    expect(sView.hasZhipuApiKey).toBe(true);
    expect(sView.zhipuApiKeyPreview).toBe("zhip••••6666");
    expect(sView.zhipuSearchEngine).toBe("search_std");
    expect(sView.jinaReaderEnabled).toBe(false);
    expect(sView.hasJinaApiKey).toBe(true);
    expect(sView.jinaApiKeyPreview).toBe("jina••••5555");

    // Raw secrets must never leak into client view JSON
    const serializedView = JSON.stringify(putJson);
    expect(serializedView).not.toContain("AIzaSySecretGeminiKey9876");
    expect(serializedView).not.toContain("serper-secret-key-8888");
    expect(serializedView).not.toContain("bocha-secret-key-7777");
    expect(serializedView).not.toContain("zhipu-override-key-6666");
    expect(serializedView).not.toContain("jina_secret_key_5555");

    // Disk persistence keeps exact contract + untouched sections
    const disk = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(disk.search).toMatchObject({
      provider: "gemini_grounding",
      geminiApiKey: "AIzaSySecretGeminiKey9876",
      geminiBaseUrl: "https://my-proxy.example.com/gemini",
      geminiModel: "gemini-2.5-pro",
      serperApiKey: "serper-secret-key-8888",
      bochaApiKey: "bocha-secret-key-7777",
      zhipuApiKey: "zhipu-override-key-6666",
      zhipuSearchEngine: "search_std",
      jinaReaderEnabled: false,
      jinaApiKey: "jina_secret_key_5555",
    });
    expect(disk.memory).toEqual({ enabled: true, maxVectorSpaces: 2 });
    expect(disk.neural).toEqual({ enabled: true, device: "auto" });
    expect(disk.customExtensionSection).toEqual({ keep: "yes" });

    // 3. Clearing individual keys removes only those keys while retaining others
    const clearRes = await PUT(
      new Request("http://localhost/api/settings/tools", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          search: {
            clearGeminiApiKey: true,
            clearBochaApiKey: true,
            clearJinaApiKey: true,
            jinaReaderEnabled: true,
          },
        }),
      }),
    );
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as {
      data: { config: { search: Record<string, unknown> } };
    };
    expect(clearJson.data.config.search.hasGeminiApiKey).toBe(false);
    expect(clearJson.data.config.search.hasBochaApiKey).toBe(false);
    expect(clearJson.data.config.search.hasJinaApiKey).toBe(false);
    expect(clearJson.data.config.search.hasSerperApiKey).toBe(true);
    expect(clearJson.data.config.search.hasZhipuApiKey).toBe(true);
    expect(clearJson.data.config.search.jinaReaderEnabled).toBe(true);
  });

  test("POST action=test_search hits /api/web/search and returns structured summary + sampleResults", async () => {
    const piHome = makeTempPiHome();
    process.env.PI_CODING_AGENT_DIR = piHome;

    const recorded: Array<{ pathname: string; body: Record<string, unknown> | null }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        recorded.push({ pathname: url.pathname, body });
        if (url.pathname === "/api/web/search") {
          return Response.json({
            ok: true,
            provider_used: "gemini_grounding",
            synthesized_summary: "TPS61023 is a 3.7-A synchronous boost converter with 0.5-V startup.",
            tried: [{ provider: "gemini_grounding", status: "ok", count: 4 }],
            results: [
              {
                title: "TPS61023 Datasheet (TI)",
                url: "https://www.ti.com/lit/ds/symlink/tps61023.pdf",
                snippet: "0.5-V input voltage, 3.7-A valley switch current limit.",
                source: "gemini_grounding",
              },
              {
                title: "TPS61023 Product Page",
                url: "https://www.ti.com/product/TPS61023",
                snippet: "Boost converter in SOT563 package.",
                source: "gemini_grounding",
              },
              {
                title: "TPS61023 EVM User Guide",
                url: "https://www.ti.com/lit/ug/slvubl6/slvubl6.pdf",
                snippet: "Evaluation module schematic and BOM.",
                source: "gemini_grounding",
              },
              {
                title: "Fourth Result Trimmed",
                url: "https://example.com/4",
                snippet: "Should be sliced out of sampleResults",
                source: "gemini_grounding",
              },
            ],
          });
        }
        return Response.json({ ok: false, error: "404 Not Found" }, { status: 404 });
      },
    });
    liveServers.push(server);
    process.env.EDA_DAEMON_URL = `http://127.0.0.1:${server.port}`;

    const res = await POST(
      new Request("http://localhost/api/settings/tools", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "test_search",
          query: "TPS61023 datasheet pdf",
          engines: ["gemini_grounding"],
          mode: "grounded",
        }),
      }),
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      ok: boolean;
      data: {
        ok: boolean;
        providerUsed?: string;
        count: number;
        synthesizedSummary?: string;
        tried?: Array<{ provider: string; status?: string; count?: number; reason?: string }>;
        sampleResults: Array<{ title: string; url: string; snippet: string; source: string }>;
      };
    };

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.pathname).toBe("/api/web/search");
    expect(recorded[0]!.body).toEqual({
      query: "TPS61023 datasheet pdf",
      limit: 3,
      bypass_cooldown: true,
      engines: ["gemini_grounding"],
      mode: "grounded",
    });

    expect(payload.data.ok).toBe(true);
    expect(payload.data.providerUsed).toBe("gemini_grounding");
    expect(payload.data.count).toBe(4);
    expect(payload.data.synthesizedSummary).toContain("TPS61023");
    expect(payload.data.tried).toEqual([
      { provider: "gemini_grounding", status: "ok", count: 4 },
    ]);
    expect(payload.data.sampleResults).toHaveLength(3);
    expect(payload.data.sampleResults[0]).toEqual({
      title: "TPS61023 Datasheet (TI)",
      url: "https://www.ti.com/lit/ds/symlink/tps61023.pdf",
      snippet: "0.5-V input voltage, 3.7-A valley switch current limit.",
      source: "gemini_grounding",
    });
  });

  test("POST action=fetch_models target=gemini_grounding fetches live Gemini models with x-goog-api-key and sorts newest first", async () => {
    clearSearchEnvVars();
    const piHome = makeTempPiHome();
    process.env.PI_CODING_AGENT_DIR = piHome;

    let seenUrl = "";
    let seenKeyHeader = "";
    const mockGemini = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        seenUrl = `${u.pathname}${u.search}`;
        seenKeyHeader = req.headers.get("x-goog-api-key") ?? "";
        return jsonResponse({
          models: [
            {
              name: "models/text-embedding-004",
              displayName: "Embedding",
              supportedGenerationMethods: ["embedContent"],
            },
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-3.0-flash",
              displayName: "Gemini 3.0 Flash",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-2.5-pro",
              displayName: "Gemini 2.5 Pro",
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        });
      },
    });
    liveServers.push(mockGemini);

    const res = await POST(
      new Request("http://localhost/api/settings/tools", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "fetch_models",
          target: "gemini_grounding",
          apiKey: "AIzaLiveFetchTest1234",
          baseUrl: `http://127.0.0.1:${mockGemini.port}/v1beta`,
        }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      data: { ok: boolean; models: Array<{ id: string; displayName?: string }> };
    };
    expect(json.ok).toBe(true);
    expect(json.data.ok).toBe(true);
    expect(seenUrl).toBe("/v1beta/models?pageSize=100");
    expect(seenKeyHeader).toBe("AIzaLiveFetchTest1234");
    expect(json.data.models.map((m) => m.id)).toEqual([
      "gemini-3.0-flash",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
    ]);
  });
});

describe("ToolsSettingsSection Web Search UI (happy-dom)", () => {
  test("has no native <select> or <datalist> elements", async () => {
    const text = await Bun.file(path.resolve("components/ToolsSettingsSection.tsx")).text();
    expect(text).not.toMatch(/<select[\s>/]/i);
    expect(text).not.toMatch(/<datalist[\s>/]/i);
  });

  test("renders 3 search tabs, inherited badges, tab switching, hardware presets, and rich preview", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;

    const fetchCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = init?.method ?? "GET";
      const parsedBody =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      fetchCalls.push({ url, method, body: parsedBody });

      if (url.startsWith("/api/settings/agent-models")) {
        return jsonResponse({ ok: true, data: { availableModels: [] } });
      }
      if (url.startsWith("/api/settings/tools") && method === "GET") {
        return jsonResponse({
          ok: true,
          data: {
            config: {
              search: {
                provider: "auto",
                enabledEngines: ["gemini_grounding", "bocha", "zhipu", "bing", "duckduckgo"],
                hasCustomEnabledEngines: true,
                geminiBaseUrl: "",
                geminiModel: "gemini-2.5-flash",
                hasGeminiApiKey: false,
                geminiApiKeyPreview: "",
                hasSerperApiKey: false,
                serperApiKeyPreview: "",
                hasBochaApiKey: true,
                bochaApiKeyPreview: "boch••••9999",
                hasZhipuApiKey: false,
                zhipuApiKeyPreview: "",
                zhipuSearchEngine: "search_pro",
                hasTavilyApiKey: false,
                tavilyApiKeyPreview: "",
                hasDeepseekApiKey: false,
                deepseekApiKeyPreview: "",
                searxngUrl: "",
                jinaReaderEnabled: true,
                hasJinaApiKey: false,
                jinaApiKeyPreview: "",
              },
              vision: {
                enabled: false,
                provider: "mistral",
                modelId: "mistral-large-4",
                baseUrl: "",
                hasApiKey: false,
                apiKeyPreview: "",
              },
              ocr: {
                enabled: false,
                provider: "mistral",
                modelId: "mistral-ocr-4-1",
                baseUrl: "https://api.mistral.ai/v1",
                hasApiKey: false,
                apiKeyPreview: "",
                autoFallbackScanned: true,
              },
            },
            inherited: {
              geminiKey: true,
              geminiBaseUrl: "https://proxy.example.com/v1beta",
              serperEnv: false,
              bochaEnv: false,
              zhipuKey: true,
              tavilyEnv: false,
              searxngEnv: false,
              deepseekKey: false,
              jinaEnv: false,
              mistralKey: false,
              visionProviderKey: false,
            },
            presets: [],
            activePresetId: null,
            configPath: "/tmp/pi-home/tools-config.json",
          },
        });
      }
      if (url.startsWith("/api/settings/tools") && method === "POST") {
        if (parsedBody?.action === "fetch_models" && parsedBody?.target === "gemini_grounding") {
          return jsonResponse({
            ok: true,
            data: {
              ok: true,
              elapsedMs: 145,
              provider: "google",
              total: 2,
              models: [
                { id: "gemini-3.0-flash", displayName: "Gemini 3.0 Flash" },
                { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash" },
              ],
            },
          });
        }
        const query = String(parsedBody?.query ?? "");
        if (query.includes("OLED")) {
          return jsonResponse({
            ok: true,
            data: {
              ok: true,
              elapsedMs: 312,
              providerUsed: "bocha",
              count: 2,
              tried: ["bocha"],
              synthesizedSummary: "0.96寸 OLED 模块采用 SSD1306 驱动，4 针 I2C 接口（GND/VCC/SCL/SDA），尺寸 27.3mm × 27.8mm。",
              sampleResults: [
                {
                  title: "0.96寸 OLED I2C 引脚与尺寸说明",
                  url: "https://wiki.example.cn/oled-096",
                  snippet: "VCC 支持 3.3V-5V，默认 I2C 地址 0x3C。",
                  source: "bocha",
                },
              ],
            },
          });
        }
        return jsonResponse({
          ok: true,
          data: {
            ok: true,
            elapsedMs: 420,
            providerUsed: "gemini_grounding",
            count: 2,
            tried: [
              { provider: "gemini_grounding", status: "ok", count: 2 },
              { provider: "bing", status: "error", reason: "timed out" },
            ],
            synthesizedSummary: "TPS61023 为 TI 3.7A 同步升压转换器，输入最低 0.5V，封装 SOT563。",
            sampleResults: [
              {
                title: "TPS61023 Datasheet PDF - TI",
                url: "https://www.ti.com/lit/ds/symlink/tps61023.pdf",
                snippet: "0.5-V input voltage synchronous boost converter.",
                source: "gemini_grounding",
              },
            ],
          },
        });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    const { createRoot } = await loadReactDom();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(ToolsSettingsSection, {})),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = () => container.textContent ?? "";

    // Header & enabled count badge
    expect(text()).toContain("网络搜索与引擎调度");
    expect(text()).toContain("已启用 5 个渠道");

    // Two-lane board renders both Enabled (priority #1..#5) and Disabled lanes with clear free-channel badges
    const enabledLane = container.querySelector('[data-testid="search-enabled-lane"]') as HTMLElement | null;
    const disabledLane = container.querySelector('[data-testid="search-disabled-lane"]') as HTMLElement | null;
    const configPanel = container.querySelector('[data-testid="search-engine-config-panel"]') as HTMLElement | null;
    expect(enabledLane).not.toBeNull();
    expect(disabledLane).not.toBeNull();
    expect(configPanel).not.toBeNull();
    expect(enabledLane!.textContent).toContain("#1");
    expect(enabledLane!.textContent).toContain("Gemini Grounding");
    expect(enabledLane!.textContent).toContain("Bing / cn.bing");
    expect(enabledLane!.textContent).toContain("免费免 Key");
    expect(disabledLane!.textContent).toContain("Serper.dev");
    expect(disabledLane!.textContent).toContain("搜狗搜索");
    expect(disabledLane!.textContent).toContain("无需配置密钥");

    // Default selected engine (Gemini Grounding) shows neutral copy, live model fetch (no stale pills), & inherited URL
    expect(configPanel!.textContent).toContain("Gemini Grounding");
    expect(configPanel!.textContent).toContain("Google 渠道");
    expect(text()).not.toContain("谷歌亲生");
    expect(text()).not.toContain("Google 权威");
    expect(text()).not.toContain("gemini-2.0-flash");
    expect(configPanel!.textContent).toContain("已自动复用 Google Key");
    expect(configPanel!.textContent).toContain("https://proxy.example.com/v1beta");

    // Click "获取模型" for Gemini Grounding and pick a dynamically fetched model
    const fetchGeminiBtn = Array.from(configPanel!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("获取模型"),
    );
    expect(fetchGeminiBtn).toBeDefined();
    await act(async () => {
      fetchGeminiBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const fetchModelsPost = fetchCalls.filter((c) => c.method === "POST").at(-1);
    expect(fetchModelsPost?.body).toMatchObject({
      action: "fetch_models",
      target: "gemini_grounding",
    });
    expect(configPanel!.textContent).toContain("gemini-3.0-flash");
    const pickNewModelBtn = Array.from(configPanel!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("gemini-3.0-flash"),
    );
    expect(pickNewModelBtn).toBeDefined();
    await act(async () => {
      pickNewModelBtn!.click();
    });
    expect(configPanel!.textContent).toContain("已获取 2 个可用模型");

    // Clicking any engine card immediately switches the config panel below
    const bochaCard = container.querySelector('[data-engine-id="bocha"]') as HTMLElement | null;
    expect(bochaCard).not.toBeNull();
    await act(async () => {
      bochaCard!.click();
    });
    expect(configPanel!.textContent).toContain("博查富摘要");
    expect(configPanel!.textContent).toContain("summary=true");

    const zhipuCard = container.querySelector('[data-engine-id="zhipu"]') as HTMLElement | null;
    await act(async () => {
      zhipuCard!.click();
    });
    expect(configPanel!.textContent).toContain("智谱搜索");
    expect(configPanel!.textContent).toContain("已自动复用智谱 Key");
    expect(configPanel!.textContent).toContain("search_pro 高阶");
    expect(configPanel!.textContent).toContain("search_std 基础");

    // Clicking a disabled free channel (搜狗搜索) shows clear zero-config activation guidance
    const sogouCard = container.querySelector('[data-engine-id="sogou"]') as HTMLElement | null;
    expect(sogouCard?.getAttribute("data-engine-lane")).toBe("disabled");
    await act(async () => {
      sogouCard!.click();
    });
    expect(configPanel!.textContent).toContain("无需 API Key");
    expect(configPanel!.textContent).toContain("免费免 Key 搜索引擎");

    // Enable 搜狗搜索 via quick "+ 启用" button -> moves from Disabled lane to Enabled lane
    const enableSogouBtn = container.querySelector('[aria-label="启用 搜狗搜索"]') as HTMLElement | null;
    expect(enableSogouBtn).not.toBeNull();
    await act(async () => {
      enableSogouBtn!.click();
    });
    expect(container.querySelector('[data-engine-id="sogou"]')?.getAttribute("data-engine-lane")).toBe("enabled");
    expect(text()).toContain("已启用 6 个渠道");

    // Reorder priority: move 博查富摘要 (#2) higher -> becomes #1 ahead of Gemini Grounding
    const moveBochaUpBtn = container.querySelector('[aria-label="提高 博查富摘要 优先级"]') as HTMLElement | null;
    expect(moveBochaUpBtn).not.toBeNull();
    await act(async () => {
      moveBochaUpBtn!.click();
    });
    const enabledIdsAfterMove = Array.from(
      enabledLane!.querySelectorAll("[data-engine-id]"),
    ).map((el) => el.getAttribute("data-engine-id"));
    expect(enabledIdsAfterMove[0]).toBe("bocha");
    expect(enabledIdsAfterMove[1]).toBe("gemini_grounding");

    // Disable 搜狗搜索 -> moves back to Disabled lane
    const disableSogouBtn = container.querySelector('[aria-label="禁用 搜狗搜索"]') as HTMLElement | null;
    expect(disableSogouBtn).not.toBeNull();
    await act(async () => {
      disableSogouBtn!.click();
    });
    expect(container.querySelector('[data-engine-id="sogou"]')?.getAttribute("data-engine-lane")).toBe("disabled");

    // Toggle Jina Reader switch in the compact Web Reader bar
    const jinaSwitch = container.querySelector('[role="switch"]') as HTMLElement | null;
    expect(jinaSwitch).not.toBeNull();
    expect(jinaSwitch!.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      jinaSwitch!.click();
    });
    expect(jinaSwitch!.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      jinaSwitch!.click();
    });
    expect(jinaSwitch!.getAttribute("aria-checked")).toBe("true");

    // Select Gemini Grounding and click single-engine "试搜"
    const geminiCard = container.querySelector('[data-engine-id="gemini_grounding"]') as HTMLElement | null;
    await act(async () => {
      geminiCard!.click();
    });
    const tryBtn = Array.from(configPanel!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "试搜",
    );
    expect(tryBtn).toBeDefined();
    await act(async () => {
      tryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const lastPostAfterTry = fetchCalls.filter((c) => c.method === "POST").at(-1);
    expect(lastPostAfterTry?.body).toMatchObject({
      action: "test_search",
      engines: ["gemini_grounding"],
    });

    // Trigger quick hardware preset: 芯片手册
    const datasheetBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("芯片手册"),
    );
    expect(datasheetBtn).toBeDefined();
    await act(async () => {
      datasheetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const postDatasheet = fetchCalls.filter((c) => c.method === "POST").at(-1);
    expect(postDatasheet?.body).toMatchObject({
      action: "test_search",
      query: "TPS61023 datasheet pdf",
    });
    expect(text()).toContain("服务端富摘要 / Grounded Summary");
    expect(text()).toContain("TPS61023 为 TI 3.7A 同步升压转换器");
    expect(text()).toContain("TPS61023 Datasheet PDF - TI");
    expect(text()).toContain("ti.com");
    expect(text()).toContain("gemini_grounding");

    // Trigger quick hardware preset: 淘宝模块
    const moduleBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("淘宝模块"),
    );
    expect(moduleBtn).toBeDefined();
    await act(async () => {
      moduleBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const postModule = fetchCalls.filter((c) => c.method === "POST").at(-1);
    expect(postModule?.body).toMatchObject({
      action: "test_search",
      query: "0.96寸 OLED I2C 模块 引脚定义 尺寸",
    });
    expect(text()).toContain("SSD1306");
    expect(text()).toContain("0.96寸 OLED I2C 引脚与尺寸说明");
    expect(text()).toContain("wiki.example.cn");
    expect(text()).toContain("bocha");

    await act(async () => {
      root.unmount();
    });
  });
});
