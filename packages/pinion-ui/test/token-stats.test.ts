/**
 * SSR render tests for the usage breakdown popover.
 *
 * The readout under the composer is hover/focus driven, so the panel itself
 * is the testable unit: given real pi stats it must spell out the token
 * ledger with full counts, and lead with the context window when the
 * session reports one.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { UsagePanel } from "@/components/TokenStats";

const STATS = {
  input: 50_000,
  output: 10_000,
  cacheRead: 40_000,
  cacheWrite: 5_000,
  total: 105_000,
};

describe("UsagePanel", () => {
  test("spells out the ledger with full counts and the cache hit rate", () => {
    const html = renderToString(createElement(UsagePanel, { tokens: STATS, cost: 0.45 }));

    expect(html).toContain("未缓存输入");
    expect(html).toContain("55,000 tok"); // fresh input + cache writes
    expect(html).toContain("缓存读取");
    expect(html).toContain("40,000 tok");
    expect(html).toContain("缓存写入");
    expect(html).toContain("5,000 tok");
    expect(html).toContain("42.1%"); // 40k / 95k
    expect(html).toContain("输出");
    expect(html).toContain("10,000 tok");
    expect(html).toContain("合计");
    expect(html).toContain("105,000 tok");
    expect(html).toContain("$0.45");
  });

  test("hides cache rows for sessions without cache activity", () => {
    const html = renderToString(
      createElement(UsagePanel, { tokens: { input: 100, output: 20, total: 120 } }),
    );

    expect(html).not.toContain("缓存读取");
    expect(html).not.toContain("缓存写入");
    expect(html).toContain("100 tok");
    expect(html).toContain("20 tok");
  });

  test("leads with the context window when the session reports one", () => {
    const html = renderToString(
      createElement(UsagePanel, { ctx: { percent: 42, tokens: 60_000, contextWindow: 200_000 } }),
    );

    expect(html).toContain("上下文已用");
    expect(html).toMatch(/42(?:<!-- -->)?%/);
    expect(html).toContain("60.0k");
    expect(html).toContain("200.0k");
  });

  test("renders a placeholder when nothing is known yet", () => {
    const html = renderToString(createElement(UsagePanel, { tokens: null }));
    expect(html).toContain("暂无用量");
  });
});
