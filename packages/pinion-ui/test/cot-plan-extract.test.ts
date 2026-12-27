import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import {
  COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
  extractCotPlanBlocks,
  hasUnclosedCotPlanTag,
  parseCotCircuitBreakerMessage,
} from "@/lib/cotPlan";
import { MessageItem } from "@/components/MessageItem";
import type { AgentMessage } from "@/lib/control/types";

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

afterEach(async () => {
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
});

describe("extractCotPlanBlocks", () => {
  test("returns plain text untouched when no <cot_plan> tag is present", () => {
    const raw = "  普通回复文本\n\n- 列表项 1\n";
    expect(extractCotPlanBlocks(raw, false)).toEqual({
      visibleText: raw,
      cotPlans: [],
    });
    expect(extractCotPlanBlocks(raw, true)).toEqual({
      visibleText: raw,
      cotPlans: [],
    });
  });

  test("extracts closed <cot_plan> block and strips XML cleanly from visibleText", () => {
    const raw =
      "<cot_plan>\n├── [现场锚点]: Block 2/4 (U2, Q2)\n└── [立刻出手]: 调用 sandbox\n</cot_plan>\n\n已更新原理图坐标并提交沙盒验证。";
    const res = extractCotPlanBlocks(raw, false);
    expect(res.cotPlans).toEqual([
      "├── [现场锚点]: Block 2/4 (U2, Q2)\n└── [立刻出手]: 调用 sandbox",
    ]);
    expect(res.visibleText).toBe("已更新原理图坐标并提交沙盒验证。");
    expect(res.visibleText).not.toContain("<cot_plan>");
    expect(res.visibleText).not.toContain("</cot_plan>");
  });

  test("returns empty visibleText when message contains only <cot_plan>", () => {
    const raw = "<cot_plan>\n├── 只调 1 颗核心器件\n└── 直接出手\n</cot_plan>";
    const res = extractCotPlanBlocks(raw, false);
    expect(res.cotPlans).toEqual(["├── 只调 1 颗核心器件\n└── 直接出手"]);
    expect(res.visibleText).toBe("");
  });

  test("catches unclosed trailing <cot_plan> during streaming without leaking XML", () => {
    const raw = "正在处理：\n<cot_plan>\n├── [现场锚点]: 待解 2 项缺陷\n├── [停损]: 禁止穷举";
    const streamingRes = extractCotPlanBlocks(raw, true);
    expect(streamingRes.cotPlans).toEqual(["├── [现场锚点]: 待解 2 项缺陷\n├── [停损]: 禁止穷举"]);
    expect(streamingRes.visibleText).toBe("正在处理：");
    expect(hasUnclosedCotPlanTag(raw)).toBe(true);

    // Non-streaming mode uses closed regex only
    const settledRes = extractCotPlanBlocks(raw, false);
    expect(settledRes.cotPlans).toEqual([]);
    expect(settledRes.visibleText).toBe(raw);
  });

  test("extracts multiple <cot_plan> blocks including closed + streaming unclosed and case-insensitive tags", () => {
    const closedMulti =
      "<COT_PLAN>第一步计划</COT_PLAN>\n中间正文\n<Cot_Plan>\n第二步计划\n</Cot_Plan>\n结尾正文";
    const r1 = extractCotPlanBlocks(closedMulti, false);
    expect(r1.cotPlans).toEqual(["第一步计划", "第二步计划"]);
    expect(r1.visibleText).toBe("中间正文\n\n结尾正文");

    const mixedStreaming = "<cot_plan>已完成段</cot_plan>\n正文\n<cot_plan>流式未闭合段";
    const r2 = extractCotPlanBlocks(mixedStreaming, true);
    expect(r2.cotPlans).toEqual(["已完成段", "流式未闭合段"]);
    expect(r2.visibleText).toBe("正文");
  });

  test("strips empty whitespace-only <cot_plan> without emitting blank entries", () => {
    const res = extractCotPlanBlocks("<cot_plan>   \n  </cot_plan>\n正文", false);
    expect(res.cotPlans).toEqual([]);
    expect(res.visibleText).toBe("正文");
  });
});

describe("parseCotCircuitBreakerMessage", () => {
  test("parses 32k circuit breaker auto-rerun details into amber status view", () => {
    const msg: AgentMessage = {
      role: "custom",
      customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
      content: "上一轮思考超过 32k 红线，已自动折叠残片并注入收束令重跑。",
      display: true,
      details: {
        reason: "circuit_breaker_32k",
        recoverAttempt: 1,
        maxRecover: 2,
        estThinkingTokens: 32840,
        elapsedMs: 118400,
        blockLabel: "Block 2/4",
      },
      timestamp: 1000,
    };
    const parsed = parseCotCircuitBreakerMessage(msg);
    expect(parsed).toEqual({
      title: "32k CoT 思考熔断自动续跑（第 1/2 次）",
      metrics: ["约 32,840 tokens", "耗时 118s", "Block 2/4"],
      detailText: "上一轮思考超过 32k 红线，已自动折叠残片并注入收束令重跑。",
      isPaused: false,
    });
  });

  test("parses stall timeout and paused/exhausted states and ignores unrelated custom messages", () => {
    const stall = parseCotCircuitBreakerMessage({
      role: "custom",
      customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
      content: "",
      display: true,
      details: { reason: "stall_timeout", attempt: 1, maxAttempts: 2, elapsedSec: 92 },
      timestamp: 1001,
    });
    expect(stall?.title).toBe("CoT 流式思考停滞自动续跑（第 1/2 次）");
    expect(stall?.metrics).toContain("耗时 92s");

    const paused = parseCotCircuitBreakerMessage({
      role: "custom",
      customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
      content: "连续 2 次触发 32k 熔断，已暂停以避免无效消耗。",
      display: true,
      details: { exhausted: true, attempt: 2, maxAttempts: 2, estThinkingTokens: 33100 },
      timestamp: 1002,
    });
    expect(paused?.isPaused).toBe(true);
    expect(paused?.title).toBe("32k CoT 思考熔断已暂停（已达自动重跑上限 2/2）");

    expect(
      parseCotCircuitBreakerMessage({
        role: "custom",
        customType: "other.internal.event",
        content: "ignore me",
        display: true,
        timestamp: 1003,
      }),
    ).toBeNull();
  });
});

describe("MessageItem CoT folding and circuit breaker rendering", () => {
  test("folds <cot_plan> into ThinkingBlock and hides raw XML from visible bubble", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const msg: AgentMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "<cot_plan>\n├── [现场锚点]: 只改 R1/R2 坐标\n└── [立刻出手]: 调 sandbox\n</cot_plan>\n\n已完成 R1/R2 调整。",
        },
      ],
      timestamp: 2000,
    };

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(MessageItem, {
          message: msg,
          toolResults: new Map(),
          toolLive: {},
          streaming: false,
        }),
      );
    });

    const textBeforeExpand = container.textContent ?? "";
    expect(textBeforeExpand).toContain("已完成 R1/R2 调整。");
    expect(textBeforeExpand).not.toContain("<cot_plan>");
    expect(textBeforeExpand).not.toContain("</cot_plan>");

    // ThinkingBlock toggle exists and starts collapsed; clicking expands the extracted plan
    const toggleBtn = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement | null;
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(toggleBtn!.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("只改 R1/R2 坐标");

    await act(async () => {
      root?.unmount();
    });
  });

  test("renders streaming unclosed <cot_plan> only as ThinkingBlock with no empty markdown bubble", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const msg: AgentMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "<cot_plan>\n├── 正在收束 Block 3 布局",
        },
      ],
      timestamp: 2001,
    };

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(MessageItem, {
          message: msg,
          toolResults: new Map(),
          toolLive: {},
          streaming: true,
        }),
      );
    });

    expect(container.textContent).not.toContain("<cot_plan>");
    expect(container.querySelector('button[aria-expanded="false"]')).toBeTruthy();
    expect(container.querySelector(".streaming-caret")).toBeNull();

    await act(async () => {
      root?.unmount();
    });
  });

  test("renders eda.cot.circuit_breaker custom message as friendly amber status strip", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const msg: AgentMessage = {
      role: "custom",
      customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
      content: "已清理自旋草稿并注入收束锚点重新执行。",
      display: true,
      details: {
        recoverAttempt: 1,
        maxRecover: 2,
        estThinkingTokens: 32910,
        elapsedSec: 105,
      },
      timestamp: 2002,
    };

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(MessageItem, {
          message: msg,
          toolResults: new Map(),
          toolLive: {},
        }),
      );
    });

    const card = container.querySelector('[data-custom-type="eda.cot.circuit_breaker"]');
    expect(card).toBeTruthy();
    expect(card!.textContent).toContain("32k CoT 思考熔断自动续跑（第 1/2 次）");
    expect(card!.textContent).toContain("约 32,910 tokens");
    expect(card!.textContent).toContain("耗时 105s");
    expect(card!.textContent).toContain("已清理自旋草稿并注入收束锚点重新执行。");

    await act(async () => {
      root?.unmount();
    });
  });
});
