/**
 * Phase 2 UI for parts memory: the settings section + the standalone library
 * modal (no native <select>/<datalist>, renders and interacts under happy-dom)
 * and the tools-config.json contract — the "search & vision" save must never
 * drop the `memory` section, and the memory save must never drop the others.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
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

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const MEMORY_PAYLOAD = {
  config: {
    enabled: true,
    autoIngestOnSelectionFinalize: true,
    defaultTrustOnIngest: "candidate",
    rerankSearchParts: true,
    maxVectorSpaces: 2,
    embedding: {
      provider: "disabled",
      modelId: "onnx-community/embeddinggemma-2-ONNX",
      baseUrl: "",
      dimensions: 256,
      queryPrefix: "",
      docPrefix: "",
      hfEndpoint: "",
      quantization: "fp16",
      hasApiKey: false,
      apiKeyPreview: "",
    },
    reranker: {
      provider: "disabled",
      modelId: "onnx-community/gte-multilingual-reranker-base",
      baseUrl: "",
      hfEndpoint: "",
      topK: 16,
      hasApiKey: false,
      apiKeyPreview: "",
    },
    summarizer: {
      enabled: false,
      provider: "deepseek",
      modelId: "",
      baseUrl: "",
      hasApiKey: false,
      apiKeyPreview: "",
    },
  },
  presets: [{ id: "mpreset_1", name: "本地离线", updatedAt: 1 }],
  activePresetId: null,
  localModelsCached: { embedding: false, reranker: false, cacheDir: "/tmp/models-cache" },
  stats: {
    totalParts: 2,
    byTrust: { pinned: 1, verified: 1, candidate: 0 },
    blacklisted: 0,
    coreDbBytes: 2048,
    vectorDbBytes: 4096,
    spaces: [],
  },
  daemonOnline: true,
  configPath: "/tmp/pi-home/tools-config.json",
};

const PART_FIXTURE = {
  lcsc_id: "C123456",
  mpn: "STM32F103C8T6",
  brand: "ST",
  category: "MCU",
  pkg: "LQFP-48",
  value: "",
  library_type: "basic",
  eda_device_uuid: "",
  datasheet_path: "/docs/stm32f103.pdf",
  pins: { "1": "VDD", "2": "VSS" },
  params: { "Supply": "3.3V" },
  tags: ["power", "mcu"],
  notes: "需要 100nF 去耦",
  summary: "",
  projects: [{ project: "demo", taskId: "t1", module: "main", usedAt: 1 }],
  trust_level: "candidate",
  blacklisted: false,
  use_count: 3,
  last_used_at: 1,
  created_at: 1,
  updated_at: 1,
  score: 0.42,
  match_sources: ["fts", "vec"],
};

interface FetchCall {
  url: string;
  method: string;
  body?: string;
}

const calls: FetchCall[] = [];
let activeWin: Window | null = null;
const originalFetch = globalThis.fetch;

function installFetch(): void {
  calls.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, body });

    if (url.startsWith("/api/settings/agent-models")) {
      return json({
        ok: true,
        data: {
          models: [{ provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" }],
        },
      });
    }
    if (url.startsWith("/api/settings/memory")) {
      if (method === "POST" && (body?.includes("test_embedding") || body?.includes('"action":"test"'))) {
        return json({ ok: true, data: { ok: true, latencyMs: 12, detectedDim: 256 } });
      }
      return json({ ok: true, data: MEMORY_PAYLOAD });
    }
    if (url.startsWith("/api/parts/catalog")) {
      if (body?.includes('"action":"radar"')) {
        return json({ ok: true, related_radar: [] });
      }
      if (body?.includes('"action":"datasheet_facts"')) {
        return json({ ok: true, facts: [] });
      }
      return json({
        ok: true,
        total_matched: 1,
        results: [
          {
            ...PART_FIXTURE,
            package: PART_FIXTURE.pkg,
            catalog_code: "013047",
            catalog_name: "微控制器(MCU)",
            stock: 12000,
            private_summary: PART_FIXTURE.summary,
          },
        ],
        stats: {
          totalParts: 1,
          totalPrivateParts: 1,
          byTrust: { pinned: 0, verified: 0, candidate: 1 },
          blacklisted: 0,
          totalAttrs: 1,
          totalSeries: 1,
          catalogCount: 1,
        },
      });
    }
    if (url.startsWith("/api/memory/actions")) {
      return json({ ok: true, ...MEMORY_PAYLOAD.stats });
    }
    if (url.startsWith("/api/memory/parts")) {
      if (method === "PATCH") {
        return json({ ok: true, part: { ...PART_FIXTURE, trust_level: "pinned" } });
      }
      if (method === "DELETE") return json({ ok: true });
      if (method === "POST") {
        if (body?.includes('"mode":"search"')) {
          return json({
            ok: true,
            total: 1,
            results: [PART_FIXTURE],
            degraded_reason: [],
          });
        }
        return json({ ok: true, count: 1, lcsc_ids: ["C123456"] });
      }
      return json({ ok: true, total: 1, results: [PART_FIXTURE] });
    }
    return json({ ok: true });
  }) as unknown as typeof fetch;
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
});

describe("parts memory components", () => {
  test("no native <select> or <datalist> in the new components", async () => {
    for (const rel of [
      "components/PartsMemorySettingsSection.tsx",
      "components/PartsMemoryModal.tsx",
    ]) {
      const text = await Bun.file(rel).text();
      expect(text).not.toMatch(/<select[\s>/]/i);
      expect(text).not.toMatch(/<datalist[\s>/]/i);
      expect(text).toContain("SelectDropdown");
    }
  });

  test("the settings section renders, loads and applies a template", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    installFetch();
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const { PartsMemorySettingsSection } = await import("@/components/PartsMemorySettingsSection");
    const reactDom = await loadReactDom();
    let root: ReturnType<typeof createRoot> | null = null;
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(createElement(PartsMemorySettingsSection, { onFeedback: () => {} }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const text = doc.body.textContent ?? "";
    expect(text).toContain("物料记忆与混合 RAG");
    expect(text).toContain("SQLite 存储健康与维护");
    expect(text).toContain("同步/重建当前模型全部向量空间");
    expect(text).toContain("导入/合并离线参数包 (.db)");
    expect(text).toContain("导出私有资产备份 (.db)");
    expect(calls.some((c) => c.url.startsWith("/api/settings/memory"))).toBe(true);

    const template = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Gemma2"),
    );
    expect(template).toBeTruthy();
    await act(async () => {
      template!.click();
    });

    expect(doc.body.textContent ?? "").toContain("未缓存");

    await act(async () => {
      root?.unmount();
    });
  });

  test("the library modal lists a part, opens it and patches trust", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    installFetch();
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const { PartsMemoryModal } = await import("@/components/PartsMemoryModal");
    const reactDom = await loadReactDom();
    let root: ReturnType<typeof createRoot> | null = null;
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(createElement(PartsMemoryModal, { onClose: () => {} }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const initialText = doc.body.textContent ?? "";
    expect(initialText).toContain("器件库 (1)");
    expect(initialText).toContain("已收藏/常用 (1)");
    expect(initialText).toContain("我的常用");
    expect(initialText).toContain("C123456");

    const row = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("C123456"),
    );
    expect(row).toBeTruthy();
    await act(async () => {
      row!.click();
    });

    const text = doc.body.textContent ?? "";
    expect(text).toContain("VDD");
    expect(text).toContain("100nF 去耦");

    // The scope pill shares the label, so take the detail toolbar button (last in DOM order).
    const pinBtn = Array.from(doc.querySelectorAll("button"))
      .filter((b) => (b.textContent ?? "").trim() === "置顶")
      .at(-1);
    expect(pinBtn).toBeTruthy();
    await act(async () => {
      pinBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/api/memory/parts/C123456"))).toBe(
      true,
    );

    await act(async () => {
      root?.unmount();
    });
  });
});

describe("tools-config.json integrity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-tools-"));
  const cfgPath = path.join(dir, "tools-config.json");
  const originalPiHome = process.env.PI_CODING_AGENT_DIR;

  function seed(): void {
    process.env.PI_CODING_AGENT_DIR = dir;
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          search: { provider: "auto" },
          vision: { enabled: false, provider: "mistral", modelId: "mistral-large-4" },
          ocr: {
            enabled: false,
            provider: "mistral",
            modelId: "mistral-ocr-4-1",
            baseUrl: "https://api.mistral.ai/v1",
            autoFallbackScanned: true,
          },
          memory: {
            enabled: true,
            autoIngestOnSelectionFinalize: true,
            defaultTrustOnIngest: "candidate",
            rerankSearchParts: true,
            maxVectorSpaces: 2,
            embedding: {
              provider: "local-onnx",
              modelId: "onnx-community/embeddinggemma-2-ONNX",
              apiKey: "sk-keep-me",
              dimensions: 256,
              quantization: "fp16",
            },
            reranker: { provider: "disabled", modelId: "gte", topK: 16 },
            summarizer: { enabled: false, provider: "deepseek", modelId: "" },
          },
          unknownFutureSection: { keep: true },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  function read(): Record<string, any> {
    return JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
  }

  afterEach(() => {
    if (originalPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalPiHome;
  });

  test("saving search/vision/ocr keeps the memory section and unknown keys", async () => {
    seed();
    const { PUT } = await import("@/app/api/settings/tools/route");
    const res = await PUT(
      new Request("http://localhost/api/settings/tools", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          search: { provider: "tavily" },
          vision: { enabled: true, provider: "openai", modelId: "gpt-4o" },
          ocr: {
            enabled: true,
            provider: "mistral",
            modelId: "mistral-ocr-4-1",
            baseUrl: "https://api.mistral.ai/v1",
            autoFallbackScanned: false,
          },
        }),
      }),
    );
    expect(res.status).toBe(200);

    const after = read();
    expect(after.search.provider).toBe("tavily");
    expect(after.vision.modelId).toBe("gpt-4o");
    expect(after.memory).toBeDefined();
    expect(after.memory.enabled).toBe(true);
    expect(after.memory.embedding.provider).toBe("local-onnx");
    expect(after.memory.embedding.apiKey).toBe("sk-keep-me");
    expect(after.unknownFutureSection).toEqual({ keep: true });
  });

  test("saving memory keeps search/vision/ocr and unknown keys", async () => {
    seed();
    const { PUT } = await import("@/app/api/settings/memory/route");
    const res = await PUT(
      new Request("http://localhost/api/settings/memory", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: false,
          maxVectorSpaces: 3,
          embedding: {
            provider: "openai-compatible",
            modelId: "Alibaba-NLP/UEmbed-9B",
            baseUrl: "http://127.0.0.1:8000/v1",
            dimensions: 512,
            apiKey: "",
          },
          reranker: { provider: "rerank-api", modelId: "bge-reranker-v2-m3", topK: 8 },
          summarizer: { enabled: true, modelId: "deepseek-chat" },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const putJson = (await res.json()) as { data?: Record<string, unknown> };
    expect(putJson.data).toBeDefined();
    expect("stats" in (putJson.data ?? {})).toBe(true);
    expect("daemonOnline" in (putJson.data ?? {})).toBe(true);

    const after = read();
    expect(after.search.provider).toBe("auto");
    expect(after.vision.modelId).toBe("mistral-large-4");
    expect(after.ocr.modelId).toBe("mistral-ocr-4-1");
    expect(after.unknownFutureSection).toEqual({ keep: true });
    expect(after.memory.enabled).toBe(false);
    expect(after.memory.maxVectorSpaces).toBe(3);
    expect(after.memory.embedding.dimensions).toBe(512);
    // A blank key field must not wipe the stored secret.
    expect(after.memory.embedding.apiKey).toBe("sk-keep-me");
    expect(after.memory.reranker.provider).toBe("rerank-api");
    expect(after.memory.summarizer.enabled).toBe(true);
  });

  test("clearing the embedding key works without touching other sections", async () => {
    seed();
    const { PUT } = await import("@/app/api/settings/memory/route");
    const res = await PUT(
      new Request("http://localhost/api/settings/memory", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ embedding: { provider: "local-onnx", clearApiKey: true } }),
      }),
    );
    expect(res.status).toBe(200);
    const after = read();
    expect(after.memory.embedding.apiKey).toBeUndefined();
    expect(after.ocr.modelId).toBe("mistral-ocr-4-1");
  });
});
