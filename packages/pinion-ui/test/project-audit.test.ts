import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import {
  parseSessionJsonlText,
  scanProjectAudit,
  AUDIT_STATS_CACHE_FILENAME,
} from "@/lib/audit/scanner";
import {
  buildAuditMarkdownReport,
  type ProjectAuditResponse,
} from "@/lib/audit/types";
import { ProjectAuditSection } from "@/components/ProjectAuditSection";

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

const tempDirs: string[] = [];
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("Project Audit JSONL parser & cached scanner", () => {
  test("parses tokens, cache hit, hard/soft tool errors, base64 stripping, and breaker events", () => {
    const bigBase64 = "A".repeat(45_000);
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "11111111-2222-3333-4444-555555555555",
        timestamp: "2026-12-27T08:00:00.000Z",
        cwd: "E:\\demo\\proj-sensor",
      }),
      JSON.stringify({
        type: "session_info",
        name: "[脚本] T1-power",
        timestamp: "2026-12-27T08:00:01.000Z",
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-27T08:01:00.000Z",
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          stopReason: "toolUse",
          durationMs: 4200,
          timestamp: Date.parse("2026-12-27T08:01:00.000Z"),
          usage: {
            input: 2000,
            cacheRead: 8000,
            cacheWrite: 0,
            output: 500,
            reasoning: 300,
            totalTokens: 10500,
            cost: { input: 0.002, output: 0.001, cacheRead: 0.0004, cacheWrite: 0, total: 0.0034 },
          },
        },
      }),
      // Large image toolResult (success, nested ok:false must NOT trigger soft failure)
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-27T08:01:02.000Z",
        message: {
          role: "toolResult",
          toolName: "eda_render_schematic",
          isError: false,
          timestamp: Date.parse("2026-12-27T08:01:02.000Z"),
          content: [
            { type: "text", text: JSON.stringify({ ok: true, nested: { ok: false } }) },
            { type: "image", mimeType: "image/png", data: bigBase64 },
          ],
        },
      }),
      // Hard tool error
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-27T08:01:05.000Z",
        message: {
          role: "toolResult",
          toolName: "eda_sch_place",
          isError: true,
          timestamp: Date.parse("2026-12-27T08:01:05.000Z"),
          content: [{ type: "text", text: '{"ok":false,"error":"pin collision on U1"}' }],
        },
      }),
      // Soft tool failure (isError=false, top-level ok:false)
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-27T08:01:08.000Z",
        message: {
          role: "toolResult",
          toolName: "subsession",
          isError: false,
          timestamp: Date.parse("2026-12-27T08:01:08.000Z"),
          content: [{ type: "text", text: '{"ok":false,"error":"gate_blocked"}' }],
        },
      }),
      // Aborted spin turn + CoT 32k circuit breaker custom message
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-27T08:02:00.000Z",
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          stopReason: "aborted",
          timestamp: Date.parse("2026-12-27T08:02:00.000Z"),
        },
      }),
      JSON.stringify({
        type: "custom_message",
        customType: "eda.cot.circuit_breaker",
        timestamp: "2026-12-27T08:02:01.000Z",
      }),
      JSON.stringify({
        type: "compaction",
        timestamp: "2026-12-27T08:03:00.000Z",
      }),
    ].join("\n");

    const rec = parseSessionJsonlText(lines, {
      filePath: "session.jsonl",
      mtimeMs: 1_700_000_000_000,
      size: lines.length,
    });

    expect(rec.piSessionId).toBe("11111111-2222-3333-4444-555555555555");
    expect(rec.sessionNameFromLog).toBe("[脚本] T1-power");
    expect(rec.assistantTurns).toBe(2);
    expect(rec.abortedTurns).toBe(1);
    expect(rec.circuitBreakerCount).toBe(1);
    expect(rec.compactionCount).toBe(1);
    expect(rec.totalTokens).toBe(10500);
    expect(rec.cacheReadTokens).toBe(8000);
    expect(rec.reasoningTokens).toBe(300);
    expect(rec.costTotal).toBeCloseTo(0.0034, 6);
    expect(rec.tools.eda_render_schematic).toEqual({ calls: 1, hardErrors: 0, softErrors: 0 });
    expect(rec.tools.eda_sch_place).toEqual({
      calls: 1,
      hardErrors: 1,
      softErrors: 0,
      lastErrorSample: "pin collision on U1",
    });
    expect(rec.tools.subsession).toEqual({
      calls: 1,
      hardErrors: 0,
      softErrors: 1,
      lastErrorSample: "gate_blocked",
    });
  });

  test("scans pi-home sessions, resolves .eda-project.json names, caches across reads, and builds Markdown report", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-audit-test-"));
    tempDirs.push(tmpRoot);

    const piHome = path.join(tmpRoot, "pi-home");
    const wsSch = path.join(tmpRoot, "ws-a");
    const wsPcb = path.join(tmpRoot, "ws-b");
    fs.mkdirSync(path.join(piHome, "sessions", "proj-a"), { recursive: true });
    fs.mkdirSync(path.join(piHome, "sessions", "proj-b"), { recursive: true });
    fs.mkdirSync(wsSch, { recursive: true });
    fs.mkdirSync(wsPcb, { recursive: true });

    fs.writeFileSync(
      path.join(wsSch, ".eda-project.json"),
      JSON.stringify({ name: "温湿度传感板" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(wsPcb, ".eda-project.json"),
      JSON.stringify({ name: "无刷电调板" }),
      "utf8",
    );

    const now = Date.now();
    const schLog = [
      JSON.stringify({ type: "session", id: "aaa", cwd: wsSch, timestamp: new Date(now - 3600_000).toISOString() }),
      JSON.stringify({ type: "session_info", name: "[脚本] T1-电源", timestamp: new Date(now - 3500_000).toISOString() }),
      JSON.stringify({
        type: "message",
        timestamp: new Date(now - 3400_000).toISOString(),
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          stopReason: "toolUse",
          durationMs: 3000,
          timestamp: now - 3400_000,
          usage: { input: 1000, cacheRead: 9000, cacheWrite: 0, output: 200, totalTokens: 10200, cost: { total: 0.01 } },
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: new Date(now - 3300_000).toISOString(),
        message: {
          role: "toolResult",
          toolName: "eda_sch_place",
          isError: false,
          timestamp: now - 3300_000,
          content: [{ type: "text", text: '{"ok":true}' }],
        },
      }),
    ].join("\n");

    const pcbLog = [
      JSON.stringify({ type: "session", id: "bbb", cwd: wsPcb, timestamp: new Date(now - 2000_000).toISOString() }),
      JSON.stringify({ type: "session_info", name: "[PCB终审] 终审调优", timestamp: new Date(now - 1900_000).toISOString() }),
      JSON.stringify({
        type: "message",
        timestamp: new Date(now - 1800_000).toISOString(),
        message: {
          role: "assistant",
          provider: "mistral",
          model: "mistral-5-flash",
          stopReason: "toolUse",
          durationMs: 5000,
          timestamp: now - 1800_000,
          usage: { input: 4000, cacheRead: 0, cacheWrite: 0, output: 1000, totalTokens: 5000, cost: { total: 0.02 } },
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: new Date(now - 1700_000).toISOString(),
        message: {
          role: "toolResult",
          toolName: "eda_pcb_tool_run",
          isError: true,
          timestamp: now - 1700_000,
          content: [{ type: "text", text: '{"ok":false,"error":"route blocked"}' }],
        },
      }),
    ].join("\n");

    fs.writeFileSync(path.join(piHome, "sessions", "proj-a", "2026-12-27_aaa.jsonl"), schLog, "utf8");
    fs.writeFileSync(path.join(piHome, "sessions", "proj-b", "2026-12-27_bbb.jsonl"), pcbLog, "utf8");

    const first = scanProjectAudit({ piHomeDir: piHome, nowMs: now });
    expect(first.cacheMisses).toBe(2);
    expect(first.summary.projectCount).toBe(2);
    expect(first.summary.sessionCount).toBe(2);
    expect(first.summary.totalTokens).toBe(15200);
    expect(first.summary.toolCalls).toBe(2);
    expect(first.summary.toolHardErrors).toBe(1);
    expect(first.summary.toolSuccessRate).toBeCloseTo(0.5, 5);
    expect(first.projects.map((p) => p.projectName).sort()).toEqual(["无刷电调板", "温湿度传感板"]);
    expect(fs.existsSync(path.join(piHome, AUDIT_STATS_CACHE_FILENAME))).toBe(true);

    // Second scan should hit mtime+size cache 100%
    const second = scanProjectAudit({ piHomeDir: piHome, domain: "pcb", nowMs: now });
    expect(second.cacheHits).toBe(2);
    expect(second.cacheMisses).toBe(0);
    expect(second.summary.sessionCount).toBe(1);
    expect(second.summary.totalTokens).toBe(5000);
    expect(second.byRole[0]?.role).toBe("pcb_review");

    const md = buildAuditMarkdownReport(first, true);
    expect(md).toContain("EDA-Pi 项目审计报告");
    expect(md).toContain("eda_pcb_tool_run");
    expect(md).toContain("deepseek-v4.1-flash");
  });
});

describe("ProjectAuditSection UI", () => {
  test("renders KPI cards and switches across Overview / Tools / Models / Sessions sub-tabs", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const mockPayload: ProjectAuditResponse = {
      generatedAt: Date.now(),
      scanMs: 12,
      cacheHits: 120,
      cacheMisses: 2,
      totalFilesScanned: 122,
      filters: { projectKey: "", range: "all", domain: "all" },
      projects: [
        {
          projectKey: "e:/proj/temp",
          projectName: "高精度温湿度传感器",
          cwd: "E:/proj/temp",
          sessions: 8,
          schSessions: 6,
          pcbSessions: 2,
          totalTokens: 1_500_000,
          cacheHitRate: 0.82,
          costTotal: 1.25,
          toolCalls: 100,
          toolHardErrors: 4,
          toolSoftErrors: 1,
          toolSuccessRate: 0.95,
          abortedTurns: 1,
          errorTurns: 2,
          circuitBreakerCount: 1,
          lastActiveAt: Date.now() - 120_000,
        },
      ],
      summary: {
        projectCount: 1,
        sessionCount: 8,
        assistantTurns: 64,
        toolUseTurns: 50,
        abortedTurns: 1,
        errorTurns: 2,
        turnSuccessRate: 61 / 64,
        circuitBreakerCount: 1,
        compactionCount: 0,
        totalDurationMs: 128_000,
        avgTurnMs: 2000,
        freshInputTokens: 200_000,
        cacheReadTokens: 1_100_000,
        cacheWriteTokens: 50_000,
        outputTokens: 150_000,
        reasoningTokens: 45_000,
        totalTokens: 1_500_000,
        cacheHitRate: 1_100_000 / 1_350_000,
        costInput: 0.3,
        costOutput: 0.4,
        costCacheRead: 0.5,
        costCacheWrite: 0.05,
        costTotal: 1.25,
        toolCalls: 100,
        toolHardErrors: 4,
        toolSoftErrors: 1,
        toolSuccessRate: 0.95,
        toolHardSuccessRate: 0.96,
      },
      dailyTrend: [
        {
          date: "2026-12-27",
          turns: 64,
          errorTurns: 2,
          abortedTurns: 1,
          totalTokens: 1_500_000,
          cacheReadTokens: 1_100_000,
          costTotal: 1.25,
          toolCalls: 100,
          toolErrors: 5,
        },
      ],
      byTool: [
        {
          toolName: "eda_pcb_tool_run",
          calls: 40,
          successCount: 36,
          hardErrors: 4,
          softErrors: 0,
          totalErrors: 4,
          successRate: 0.9,
          shareOfCalls: 0.4,
          sampleError: "BudgetExceeded",
        },
        {
          toolName: "eda_sch_place",
          calls: 60,
          successCount: 59,
          hardErrors: 0,
          softErrors: 1,
          totalErrors: 1,
          successRate: 59 / 60,
          shareOfCalls: 0.6,
          sampleError: "overlap_warning",
        },
      ],
      byModel: [
        {
          key: "opencode-go/deepseek-v4.1-flash",
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          turns: 64,
          errorTurns: 2,
          abortedTurns: 1,
          avgTurnMs: 2000,
          freshInputTokens: 200_000,
          cacheReadTokens: 1_100_000,
          cacheWriteTokens: 50_000,
          outputTokens: 150_000,
          reasoningTokens: 45_000,
          totalTokens: 1_500_000,
          cacheHitRate: 0.815,
          costTotal: 1.25,
          shareOfTokens: 1,
        },
      ],
      byRole: [
        {
          role: "script",
          domain: "sch",
          sessions: 6,
          turns: 48,
          errorTurns: 1,
          abortedTurns: 1,
          circuitBreakerCount: 1,
          totalTokens: 1_000_000,
          cacheHitRate: 0.83,
          costTotal: 0.85,
          toolCalls: 60,
          toolErrors: 1,
          toolSuccessRate: 59 / 60,
        },
      ],
      sessions: [
        {
          sessionKey: "s1",
          webSessionId: "s1",
          name: "[脚本] T1-power",
          projectKey: "e:/proj/temp",
          projectName: "高精度温湿度传感器",
          designDomain: "sch",
          agentRole: "script",
          primaryModel: "opencode-go/deepseek-v4.1-flash",
          startedAt: Date.now() - 600_000,
          updatedAt: Date.now() - 120_000,
          turns: 12,
          abortedTurns: 1,
          errorTurns: 0,
          circuitBreakerCount: 1,
          durationMs: 25_000,
          totalTokens: 320_000,
          cacheHitRate: 0.84,
          costTotal: 0.25,
          toolCalls: 18,
          toolErrors: 1,
          toolSuccessRate: 17 / 18,
        },
      ],
    };

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: mockPayload }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(createElement(ProjectAuditSection, { isZh: true, onFeedback: () => {} }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    // Overview KPIs & project rollup
    let text = doc.body.textContent ?? "";
    expect(text).toContain("项目审计与运行数据");
    expect(text).toContain("95.0%");
    expect(text).toContain("1.5M");
    expect(text).toContain("$1.25");
    expect(text).toContain("高精度温湿度传感器");
    expect(text).toContain("BudgetExceeded");

    // Switch to Tools tab
    const toolsBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("工具成功率 (2)"),
    );
    expect(toolsBtn).toBeTruthy();
    await act(async () => {
      toolsBtn!.click();
    });
    text = doc.body.textContent ?? "";
    expect(text).toContain("eda_pcb_tool_run");
    expect(text).toContain("eda_sch_place");

    // Switch to Models & Roles tab
    const modelsBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("模型与角色 (1)"),
    );
    expect(modelsBtn).toBeTruthy();
    await act(async () => {
      modelsBtn!.click();
    });
    text = doc.body.textContent ?? "";
    expect(text).toContain("deepseek-v4.1-flash");
    expect(text).toContain("SCH 脚本");

    // Switch to Sessions tab
    const sessionsBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("会话明细 (1)"),
    );
    expect(sessionsBtn).toBeTruthy();
    await act(async () => {
      sessionsBtn!.click();
    });
    text = doc.body.textContent ?? "";
    expect(text).toContain("[脚本] T1-power");

    await act(async () => {
      root?.unmount();
    });
  });
});
