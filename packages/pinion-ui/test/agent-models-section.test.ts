/**
 * Settings → Agent models: the role cards must list the models the API
 * returns. The route answers with the `{ ok, data }` envelope like every
 * other route, and reading the fields off the top level used to leave every
 * role picker empty.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { loadReactDom } from "./helpers/dom";
import { Window } from "happy-dom";
import { AgentModelsSection } from "@/components/AgentModelsSection";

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

describe("AgentModelsSection", () => {
  test("role pickers list the models from the API envelope", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            roleModels: {},
            availableModels: [
              { provider: "opencode-go", id: "qwen3.8-max", name: "Qwen3.8 Max" },
              { provider: "minimax-cn-coding-plan", id: "minimax-m3", name: "MiniMax-M3" },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(createElement(AgentModelsSection, { isZh: true, onFeedback: () => {} }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const trigger = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-haspopup") === "listbox",
    );
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
    });

    const text = doc.body.textContent ?? "";
    expect(text).toContain("Qwen3.8 Max");
    expect(text).toContain("MiniMax-M3");
    expect(text).toContain("恢复默认（留空）");
    expect(text).toContain("SCH 终审与 PCB 交接 (S4)");
    expect(text).toContain("PCB 编排主脑");
    expect(text).toContain("实板电气布线铺铜微调");
    expect(text).toContain("PCB 局部布局");
    expect(text).toContain("PCB 终审签收");
    expect(text).toContain("严禁直接微操改板");
    expect(text).toContain("绝不回退原理图脚本");
    expect(text).toContain("32k CoT 思考熔断自愈（全局安全底线）");
    expect(text).toContain("默认（按需注入）");
    expect(text).toContain("默认（关闭）");

    await act(async () => {
      root?.unmount();
    });
  });

  test("toggles global 32k CoT circuit breaker, picks 4-level CoT mode, and clears prefill cache", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const requests: Array<{ method: string; body?: Record<string, unknown> }> = [];
    const now = Date.now();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ method, body });

      if (method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              roleModels: {
                script: { provider: "opencode-go", modelId: "qwen3.8-max" },
                pcb_layout: { provider: "deepseek", modelId: "deepseek-reasoner" },
              },
              availableModels: [
                { provider: "opencode-go", id: "qwen3.8-max", name: "Qwen3.8 Max" },
                { provider: "deepseek", id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
              ],
              cotCircuitBreakerEnabled: true,
              prefillCache: [
                {
                  key: "opencode-go|openai-completions|https://api.example.com|qwen3.8-max|1",
                  provider: "opencode-go",
                  api: "openai-completions",
                  modelId: "qwen3.8-max",
                  thinkingEnabled: true,
                  status: "supported_reasoning",
                  probedAt: now,
                  expiresAt: now + 86400_000,
                },
                {
                  key: "deepseek|openai-completions|https://api.deepseek.com|deepseek-reasoner|1",
                  provider: "deepseek",
                  api: "openai-completions",
                  modelId: "deepseek-reasoner",
                  thinkingEnabled: true,
                  status: "unsupported",
                  reason: "400 prefill not allowed",
                  probedAt: now,
                  expiresAt: now + 86400_000,
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "PUT") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              roleModels: body?.roleModels ?? {},
              cotCircuitBreakerEnabled:
                typeof body?.cotCircuitBreakerEnabled === "boolean"
                  ? body.cotCircuitBreakerEnabled
                  : true,
              presets: [],
              activePresetId: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (method === "POST" && body?.action === "clear_prefill_cache") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              prefillCache: [
                {
                  key: "deepseek|openai-completions|https://api.deepseek.com|deepseek-reasoner|1",
                  provider: "deepseek",
                  api: "openai-completions",
                  modelId: "deepseek-reasoner",
                  thinkingEnabled: true,
                  status: "unsupported",
                  probedAt: now,
                  expiresAt: now + 86400_000,
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const feedback: string[] = [];

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(AgentModelsSection, {
          isZh: true,
          onFeedback: (msg) => feedback.push(msg),
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Prefill badges rendered for both supported and unsupported cached models
    expect(doc.body.textContent).toContain("预填充：已支持");
    expect(doc.body.textContent).toContain("预填充：不支持（走三段尾锚）");

    // 1. Toggle global 32k circuit breaker off
    const breakerSwitch = doc.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(breakerSwitch).toBeTruthy();
    expect(breakerSwitch!.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      breakerSwitch!.click();
    });
    expect(breakerSwitch!.getAttribute("aria-checked")).toBe("false");
    expect(
      requests.some(
        (r) => r.method === "PUT" && r.body?.cotCircuitBreakerEnabled === false,
      ),
    ).toBe(true);

    // 2. Open Script role CoT dropdown and select "强效 + 预填充"
    const scriptCotTrigger = Array.from(doc.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "脚本子会话 注入 CoT",
    );
    expect(scriptCotTrigger).toBeTruthy();
    await act(async () => {
      scriptCotTrigger!.click();
    });
    const prefillOption = Array.from(doc.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent?.includes("强效 + 预填充"),
    ) as HTMLButtonElement | undefined;
    expect(prefillOption).toBeTruthy();
    await act(async () => {
      prefillOption!.click();
    });

    // 3. Click "重测" for script model to clear its prefill cache -> shows auto-probe hint
    const reprobeBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重测"),
    );
    expect(reprobeBtn).toBeTruthy();
    await act(async () => {
      reprobeBtn!.click();
    });
    expect(
      requests.some(
        (r) =>
          r.method === "POST" &&
          r.body?.action === "clear_prefill_cache" &&
          r.body?.provider === "opencode-go" &&
          r.body?.modelId === "qwen3.8-max",
      ),
    ).toBe(true);
    expect(doc.body.textContent).toContain("预填充：首次运行自动嗅探");

    // 4. Click Save and verify roleModels.script.cotInjection === "prefill" + cotCircuitBreakerEnabled === false
    const saveBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保存配置"),
    );
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });
    const saveReq = requests.filter((r) => r.method === "PUT").at(-1);
    expect(saveReq?.body?.cotCircuitBreakerEnabled).toBe(false);
    expect(
      (saveReq?.body?.roleModels as Record<string, { cotInjection?: string }>)?.script
        ?.cotInjection,
    ).toBe("prefill");

    await act(async () => {
      root?.unmount();
    });
  });
});
