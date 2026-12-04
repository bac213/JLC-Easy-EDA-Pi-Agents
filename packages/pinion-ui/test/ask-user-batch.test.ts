import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { DialogModal, parseAskUserBatch } from "@/components/Overlays";
import { I18nProvider } from "@/components/I18nProvider";
import type { ExtensionUiRequest } from "@/lib/control/types";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLTextAreaElement",
  "HTMLInputElement",
  "Element",
  "Node",
  "Text",
  "Comment",
  "DocumentFragment",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "PointerEvent",
  "localStorage",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];

function clearDomGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) delete g[k];
}

function installDom(): Window {
  const win = new Window({ width: 900, height: 800, url: "http://localhost:49630/" });
  const g = globalThis as unknown as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  g.window = win;
  for (const k of DOM_GLOBALS) g[k] = w[k];
  return win;
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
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

describe("ask_user batch confirmation card", () => {
  test("parses structured editor payload and ignores regular editor dialogs", () => {
    const regular: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "d1",
      method: "editor",
      title: "Edit file",
      prefill: "hello world",
    };
    expect(parseAskUserBatch(regular)).toBeNull();

    const batchReq: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "d2",
      method: "editor",
      title: "QSD_LO 拍板",
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "QSD_LO 拍板",
        questions: [{ id: "q1", question: "ADC 供电域？", options: ["3.3V", "5V"] }],
      }),
    };
    const parsed = parseAskUserBatch(batchReq);
    expect(parsed?.questions).toHaveLength(1);
    expect(parsed?.questions[0].id).toBe("q1");
  });

  test("single question requires explicit confirmation and supports supplementary note", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const submitted: Array<{ id: string; payload: { value?: string; cancelled?: boolean } }> = [];
    const dialog: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "dlg-single",
      method: "editor",
      title: "ADC 电压域确认",
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "ADC 电压域确认",
        questions: [
          {
            id: "adc_domain",
            question: "ADC 电压域确认",
            options: ["3.3V 域（需电平转换）", "5V 域（直连）"],
            multi_select: false,
            allow_custom: true,
          },
        ],
      }),
    };

    const reactDom = await loadReactDom();
    let root: ReturnType<typeof createRoot> | null = null;
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(
          I18nProvider,
          null,
          createElement(DialogModal, {
            dialog,
            onAnswer: (id, payload) => submitted.push({ id, payload }),
          }),
        ) as never,
      );
    });

    const buttons = () => Array.from(doc.querySelectorAll("button"));
    const optBtn = buttons().find((b) => b.textContent?.includes("3.3V 域"));
    expect(optBtn).toBeDefined();

    // Selecting an option must NOT submit immediately
    await act(async () => {
      (optBtn as HTMLElement).click();
    });
    expect(submitted).toHaveLength(0);

    // Add optional supplementary note
    const noteBox = doc.querySelector("textarea") as HTMLTextAreaElement;
    expect(noteBox).not.toBeNull();
    await act(async () => {
      setNativeValue(noteBox, "同时预留串联 33R 阻尼电阻");
    });

    // Now click Confirm & Submit
    const confirmBtn = buttons().find((b) => b.textContent?.includes("确认提交"));
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      (confirmBtn as HTMLElement).click();
    });

    expect(submitted).toHaveLength(1);
    const parsed = JSON.parse(submitted[0].payload.value ?? "{}");
    expect(parsed.answers).toEqual([
      {
        id: "adc_domain",
        question: "ADC 电压域确认",
        selected: ["3.3V 域（需电平转换）"],
      },
    ]);
    expect(parsed.note).toBe("同时预留串联 33R 阻尼电阻");

    await act(async () => {
      root?.unmount();
    });
  });

  test("multi-question deck collects answers across steps and submits with final note", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const submitted: Array<{ id: string; payload: { value?: string; cancelled?: boolean } }> = [];
    const dialog: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "dlg-multi",
      method: "editor",
      title: "QSD_LO 2 项关键决策",
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "QSD_LO 2 项关键决策",
        questions: [
          {
            id: "q1",
            question: "主控芯片？",
            options: ["STM32H7", "RP2350"],
            multi_select: false,
            allow_custom: true,
          },
          {
            id: "q2",
            question: "需要保留哪些接口？",
            options: ["USB-C", "SWD", "UART"],
            multi_select: true,
            allow_custom: false,
          },
        ],
      }),
    };

    const reactDom = await loadReactDom();
    let root: ReturnType<typeof createRoot> | null = null;
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(
          I18nProvider,
          null,
          createElement(DialogModal, {
            dialog,
            onAnswer: (id, payload) => submitted.push({ id, payload }),
          }),
        ) as never,
      );
    });

    const findBtn = (text: string) =>
      Array.from(doc.querySelectorAll("button")).find((b) => b.textContent?.includes(text)) as
        | HTMLElement
        | undefined;

    // Step Q1: pick STM32H7 and go next
    await act(async () => {
      findBtn("STM32H7")!.click();
    });
    await act(async () => {
      findBtn("下一题")!.click();
    });

    // Step Q2 (multi-select): pick USB-C and SWD, then go to confirm step
    await act(async () => {
      findBtn("USB-C")!.click();
    });
    await act(async () => {
      findBtn("SWD")!.click();
    });
    await act(async () => {
      findBtn("去确认")!.click();
    });

    expect(submitted).toHaveLength(0);

    // Final confirm step: add note and submit
    const noteBox = doc.querySelector("textarea") as HTMLTextAreaElement;
    expect(noteBox).not.toBeNull();
    await act(async () => {
      setNativeValue(noteBox, "优先用立创基础库物料");
    });
    await act(async () => {
      findBtn("确认并提交")!.click();
    });

    expect(submitted).toHaveLength(1);
    const parsed = JSON.parse(submitted[0].payload.value ?? "{}");
    expect(parsed.answers).toEqual([
      { id: "q1", question: "主控芯片？", selected: ["STM32H7"] },
      { id: "q2", question: "需要保留哪些接口？", selected: ["USB-C", "SWD"] },
    ]);
    expect(parsed.note).toBe("优先用立创基础库物料");

    await act(async () => {
      root?.unmount();
    });
  });

  test("allows blank submission for single or partial-blank multi questions with explicit no-answer text", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const submitted: Array<{ id: string; payload: { value?: string; cancelled?: boolean } }> = [];
    const dialog: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "dlg-blank",
      method: "editor",
      title: "可选决策",
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "可选决策",
        questions: [
          {
            id: "q1",
            question: "供电封装偏好？",
            options: ["0402", "0603"],
            multi_select: false,
            allow_custom: true,
          },
          {
            id: "q2",
            question: "是否需要 LED 指示灯？",
            options: ["需要", "不需要"],
            multi_select: false,
            allow_custom: true,
          },
        ],
      }),
    };

    const reactDom = await loadReactDom();
    let root: ReturnType<typeof createRoot> | null = null;
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(
          I18nProvider,
          null,
          createElement(DialogModal, {
            dialog,
            onAnswer: (id, payload) => submitted.push({ id, payload }),
          }),
        ) as never,
      );
    });

    const findBtn = (text: string) =>
      Array.from(doc.querySelectorAll("button")).find((b) => b.textContent?.includes(text)) as
        | HTMLElement
        | undefined;

    // Leave Q1 blank, jump to Q2, pick "需要", then jump to confirm & submit
    await act(async () => {
      findBtn("下一题")!.click();
    });
    await act(async () => {
      findBtn("需要")!.click();
    });
    await act(async () => {
      findBtn("去确认")!.click();
    });
    await act(async () => {
      findBtn("确认并提交")!.click();
    });

    expect(submitted).toHaveLength(1);
    const parsed = JSON.parse(submitted[0].payload.value ?? "{}");
    expect(parsed.answers).toEqual([
      {
        id: "q1",
        question: "供电封装偏好？",
        selected: [],
        answer: "用户没有对这个问题做回答。",
      },
      {
        id: "q2",
        question: "是否需要 LED 指示灯？",
        selected: ["需要"],
      },
    ]);

    await act(async () => {
      root?.unmount();
    });
  });
});
