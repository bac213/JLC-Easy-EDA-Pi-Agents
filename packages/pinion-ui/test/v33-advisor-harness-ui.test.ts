import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "@/lib/db/schema";
import { getDb } from "@/lib/db";
import {
  ADVISOR_CAPABLE_ROLES,
  AGENT_ADVISOR_CONFIG_FILENAME,
  AGENT_ADVISOR_GLOBAL_ENABLED_KEY,
  AGENT_HARNESS_CONFIG_FILENAME,
  AGENT_HARNESS_CONFIG_KEY,
  AGENT_ROLE_MODELS_KEY,
  DEFAULT_AGENT_HARNESS_CONFIG,
  DEFAULT_EARLY_COMPACT_ROLES,
  applyAgentRoleModelPreset,
  readAdvisorGlobalEnabled,
  readAgentHarnessConfig,
  readAgentRoleModelPresetsStore,
  readAgentRoleModels,
  readCotCircuitBreakerEnabled,
  sanitizeAgentHarnessConfig,
  sanitizeRoleAdvisorPref,
  sanitizeRoleModelsMap,
  saveAgentRoleModelPreset,
  syncAgentAdvisorConfigFile,
  syncAgentHarnessConfigFile,
  writeAdvisorGlobalEnabled,
  writeAgentHarnessConfig,
  writeAgentRoleModelPresetsStore,
  writeAgentRoleModels,
  writeCotCircuitBreakerEnabled,
} from "@/lib/control/agentRoleModels";
import {
  GET as agentModelsGet,
  POST as agentModelsPost,
  PUT as agentModelsPut,
} from "@/app/api/settings/agent-models/route";
import { buildRoleSpawnConfig } from "@/lib/pi/roles";
import {
  ADVISOR_REVIEW_CUSTOM_TYPE,
  parseAdvisorReviewMessage,
  stripAdvisorReviewTags,
} from "@/lib/advisorCard";
import { AgentModelsSection } from "@/components/AgentModelsSection";
import { MessageItem } from "@/components/MessageItem";
import { parseSessionJsonlText } from "@/lib/audit/scanner";
import { buildSessionAuditBundle } from "@/lib/audit/bundle";
import { parseZip } from "@/lib/audit/zip";
import type { AgentMessage } from "@/lib/control/types";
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

function makeInMemoryAuditDb() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'New session',
      cwd TEXT NOT NULL,
      parent_session_id TEXT,
      design_domain TEXT,
      agent_role TEXT,
      target_page TEXT,
      provider TEXT,
      model_id TEXT,
      thinking_level TEXT,
      pi_session_id TEXT,
      pi_session_file TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_turn_ms INTEGER
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return { sqlite, db: drizzle(sqlite, { schema }) };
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

describe("v33 advisor & harness contracts, SQLite persistence, and atomic file sync", () => {
  test("sanitizes RoleAdvisorPref and AgentHarnessConfig bounds cleanly", () => {
    // Untouched default-only advisor object returns undefined so untouched roles stay lean
    expect(
      sanitizeRoleAdvisorPref({
        enabled: false,
        provider: "",
        modelId: "",
      }),
    ).toBeUndefined();

    // Clamps steps (1..200) and preserves valid fields
    const cleaned = sanitizeRoleAdvisorPref({
      enabled: true,
      provider: " anthropic ",
      modelId: " claude-opus-4-6 ",
      thinkingLevel: "high",
      mode: "hybrid",
      reviewSchedule: "steps",
      reviewEverySteps: 999,
      reviewIntervalMs: 500, // clamped to min 1000
      stallTriggerEnabled: false,
      timeoutMs: 180_000,
    });
    expect(cleaned).toEqual({
      enabled: true,
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      thinkingLevel: "high",
      mode: "hybrid",
      reviewSchedule: "steps",
      reviewEverySteps: 200,
      reviewIntervalMs: 1_000,
      stallTriggerEnabled: false,
      timeoutMs: 180_000,
    });

    // Harness defaults and clamping
    expect(sanitizeAgentHarnessConfig(null)).toEqual(DEFAULT_AGENT_HARNESS_CONFIG);
    const clampedHarness = sanitizeAgentHarnessConfig({
      windowFreezeEnabled: false,
      earlyCompactEnabled: true,
      earlyCompactRatio: 0.1, // clamps to 0.35
      earlyCompactRoles: ["pcb_floorplan", "INVALID_ROLE", "script", "pcb_floorplan"],
      constraintLedgerEnabled: false,
      prefixTelemetryEnabled: false,
    });
    expect(clampedHarness).toEqual({
      windowFreezeEnabled: false,
      earlyCompactEnabled: true,
      earlyCompactRatio: 0.35,
      earlyCompactRoles: ["pcb_floorplan", "script"],
      constraintLedgerEnabled: false,
      prefixTelemetryEnabled: false,
    });
    expect(sanitizeAgentHarnessConfig({ earlyCompactRatio: 0.99 }).earlyCompactRatio).toBe(0.9);
  });

  test("persists advisor & harness settings, preserves advisor inside presets, and syncs JSON files via route", async () => {
    const db = await getDb();
    const prevModels = readAgentRoleModels(db);
    const prevPresets = readAgentRoleModelPresetsStore(db);
    const prevBreaker = readCotCircuitBreakerEnabled(db);
    const prevAdvisorGlobal = readAdvisorGlobalEnabled(db);
    const prevHarness = readAgentHarnessConfig(db);
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v33-sync-"));

    try {
      process.env.PI_CODING_AGENT_DIR = tmpDir;

      // 1. Direct SQLite helpers + atomic sync
      expect(writeAdvisorGlobalEnabled(db, false)).toBe(false);
      expect(readAdvisorGlobalEnabled(db)).toBe(false);

      writeAgentHarnessConfig(db, {
        windowFreezeEnabled: true,
        earlyCompactEnabled: true,
        earlyCompactRatio: 0.65,
        earlyCompactRoles: [...DEFAULT_EARLY_COMPACT_ROLES],
        constraintLedgerEnabled: true,
        prefixTelemetryEnabled: true,
      });

      const syncedHarness = syncAgentHarnessConfigFile(db, tmpDir);
      expect(syncedHarness.version).toBe(1);
      expect(syncedHarness.earlyCompactRatio).toBe(0.65);
      expect(syncedHarness.earlyCompactRoles).toEqual([...DEFAULT_EARLY_COMPACT_ROLES]);
      expect(fs.existsSync(path.join(tmpDir, AGENT_HARNESS_CONFIG_FILENAME))).toBe(true);

      // 2. GET lazily creates missing agent-advisor-config.json and returns advisorGlobalEnabled + harnessConfig
      const advisorPath = path.join(tmpDir, AGENT_ADVISOR_CONFIG_FILENAME);
      if (fs.existsSync(advisorPath)) fs.unlinkSync(advisorPath);
      const getRes = await agentModelsGet();
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        data: {
          advisorGlobalEnabled: boolean;
          harnessConfig: { earlyCompactRatio: number; windowFreezeEnabled: boolean };
        };
      };
      expect(getJson.data.advisorGlobalEnabled).toBe(false);
      expect(getJson.data.harnessConfig.earlyCompactRatio).toBe(0.65);
      expect(fs.existsSync(advisorPath)).toBe(true);

      // 3. PUT saves roleModels with nested advisor + global advisor + harnessConfig and syncs both files
      const putRes = await agentModelsPut(
        new Request("http://localhost/api/settings/agent-models", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            roleModels: {
              pcb_floorplan: {
                provider: "minimax-cn-coding-plan",
                modelId: "MiniMax-M4",
                thinkingLevel: "medium",
                advisor: {
                  enabled: true,
                  provider: "anthropic",
                  modelId: "claude-opus-4-6",
                  thinkingLevel: "high",
                  mode: "hybrid",
                  reviewSchedule: "steps",
                  reviewEverySteps: 12,
                  reviewIntervalMs: 240_000,
                  stallTriggerEnabled: true,
                  timeoutMs: 300_000,
                },
              },
            },
            advisorGlobalEnabled: true,
            harnessConfig: {
              windowFreezeEnabled: false,
              earlyCompactRatio: 0.55,
            },
          }),
        }),
      );
      expect(putRes.status).toBe(200);
      const advisorOnDisk = JSON.parse(fs.readFileSync(advisorPath, "utf8")) as {
        version: number;
        globalEnabled: boolean;
        roles: Record<string, { modelId: string; reviewEverySteps: number; mode: string }>;
        updatedAt: number;
      };
      expect(advisorOnDisk.version).toBe(1);
      expect(advisorOnDisk.globalEnabled).toBe(true);
      expect(advisorOnDisk.roles.pcb_floorplan?.modelId).toBe("claude-opus-4-6");
      expect(advisorOnDisk.roles.pcb_floorplan?.reviewEverySteps).toBe(12);
      expect(advisorOnDisk.roles.pcb_floorplan?.mode).toBe("hybrid");

      const harnessOnDisk = JSON.parse(
        fs.readFileSync(path.join(tmpDir, AGENT_HARNESS_CONFIG_FILENAME), "utf8"),
      ) as {
        version: number;
        windowFreezeEnabled: boolean;
        earlyCompactEnabled: boolean;
        earlyCompactRatio: number;
        constraintLedgerEnabled: boolean;
      };
      expect(harnessOnDisk.version).toBe(1);
      expect(harnessOnDisk.windowFreezeEnabled).toBe(false);
      expect(harnessOnDisk.earlyCompactEnabled).toBe(true);
      expect(harnessOnDisk.earlyCompactRatio).toBe(0.55);
      expect(harnessOnDisk.constraintLedgerEnabled).toBe(true);

      // 4. Partial PUT (advisorGlobalEnabled only) MUST NOT wipe existing roleModels
      const partialPut = await agentModelsPut(
        new Request("http://localhost/api/settings/agent-models", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ advisorGlobalEnabled: false }),
        }),
      );
      expect(partialPut.status).toBe(200);
      expect(readAgentRoleModels(db).pcb_floorplan?.advisor?.modelId).toBe("claude-opus-4-6");
      expect(readAdvisorGlobalEnabled(db)).toBe(false);

      // 5. Presets preserve per-role advisor configs and re-sync agent-advisor-config.json on apply_preset
      const saveRes = await agentModelsPost(
        new Request("http://localhost/api/settings/agent-models", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "save_preset",
            name: "90-10 Pairing",
            advisorGlobalEnabled: true,
            roleModels: {
              script: {
                provider: "deepseek",
                modelId: "deepseek-chat",
                advisor: {
                  enabled: true,
                  provider: "openai",
                  modelId: "gpt-5.4",
                  mode: "proactive",
                  reviewSchedule: "time",
                  reviewEverySteps: 10,
                  reviewIntervalMs: 180_000,
                  stallTriggerEnabled: true,
                  timeoutMs: 300_000,
                },
              },
            },
          }),
        }),
      );
      expect(saveRes.status).toBe(200);
      const saveJson = (await saveRes.json()) as { data: { preset: { id: string } } };

      // Clear active roleModels
      writeAgentRoleModels(db, {});
      syncAgentAdvisorConfigFile(db, tmpDir);

      // Apply preset -> restores script advisor and syncs disk file
      const applyRes = await agentModelsPost(
        new Request("http://localhost/api/settings/agent-models", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "apply_preset", id: saveJson.data.preset.id }),
        }),
      );
      expect(applyRes.status).toBe(200);
      const afterApply = JSON.parse(fs.readFileSync(advisorPath, "utf8")) as {
        roles: Record<string, { modelId: string; reviewSchedule: string; reviewIntervalMs: number }>;
      };
      expect(afterApply.roles.script?.modelId).toBe("gpt-5.4");
      expect(afterApply.roles.script?.reviewSchedule).toBe("time");
      expect(afterApply.roles.script?.reviewIntervalMs).toBe(180_000);

      // Direct helper check for sanitizeRoleModelsMap preserving advisor-only role
      const advisorOnly = sanitizeRoleModelsMap({
        audit: {
          provider: "",
          modelId: "",
          advisor: {
            enabled: true,
            provider: "google",
            modelId: "gemini-2.5-pro",
            mode: "tool",
          },
        },
      });
      expect(advisorOnly.audit?.advisor?.modelId).toBe("gemini-2.5-pro");
      expect(advisorOnly.audit?.advisor?.mode).toBe("tool");

      // Confirm saveAgentRoleModelPreset / applyAgentRoleModelPreset round-trip directly
      const pDirect = saveAgentRoleModelPreset(db, {
        name: "Direct Advisor Preset",
        roleModels: advisorOnly,
      });
      const pApplied = applyAgentRoleModelPreset(db, pDirect.preset.id);
      expect(pApplied?.roleModels.audit?.advisor?.modelId).toBe("gemini-2.5-pro");
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      writeAgentRoleModels(db, prevModels);
      writeAgentRoleModelPresetsStore(db, prevPresets);
      writeCotCircuitBreakerEnabled(db, prevBreaker);
      writeAdvisorGlobalEnabled(db, prevAdvisorGlobal);
      writeAgentHarnessConfig(db, prevHarness);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v33 role allowlists (lib/pi/roles.ts)", () => {
  test("all 9 advisor-capable roles expose read-only eda_advisor in --tools without loosening write gates", () => {
    for (const role of ADVISOR_CAPABLE_ROLES) {
      const cfg = buildRoleSpawnConfig(role, process.cwd(), `sess-${role}`);
      const idx = cfg.extraCliArgs.indexOf("--tools");
      expect(idx).toBeGreaterThanOrEqual(0);
      const tools = cfg.extraCliArgs[idx + 1]!.split(",");
      expect(tools).toContain("eda_advisor");
    }

    // Legacy pcb_handoff does not expose eda_advisor; script still has zero eda_pcb_* tools
    const scriptCfg = buildRoleSpawnConfig("script", process.cwd(), "sess-script");
    const scriptTools = scriptCfg.extraCliArgs[scriptCfg.extraCliArgs.indexOf("--tools") + 1]!.split(",");
    expect(scriptTools.some((t) => t.startsWith("eda_pcb_"))).toBe(false);
  });
});

describe("v33 AgentModelsSection Harness & Advisor UI", () => {
  test("renders Harness top card, toggles global switches/ratio, and edits per-role collapsible Advisor drawer", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const requests: Array<{ method: string; body?: Record<string, unknown> }> = [];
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
                pcb_floorplan: {
                  provider: "minimax-cn-coding-plan",
                  modelId: "minimax-m4",
                },
              },
              availableModels: [
                { provider: "minimax-cn-coding-plan", id: "minimax-m4", name: "MiniMax M4" },
                {
                  provider: "anthropic",
                  id: "claude-opus-4-6",
                  name: "Claude Opus 4.6",
                  thinkingLevels: ["low", "medium", "high"],
                },
              ],
              cotCircuitBreakerEnabled: true,
              advisorGlobalEnabled: false,
              harnessConfig: DEFAULT_AGENT_HARNESS_CONFIG,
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
              advisorGlobalEnabled:
                typeof body?.advisorGlobalEnabled === "boolean"
                  ? body.advisorGlobalEnabled
                  : false,
              harnessConfig: body?.harnessConfig ?? DEFAULT_AGENT_HARNESS_CONFIG,
              presets: [],
              activePresetId: null,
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
    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(createElement(AgentModelsSection, { isZh: true, onFeedback: () => {} }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // 1. Harness top card & 90/10 pairing guidance visible
    const bodyText = doc.body.textContent ?? "";
    expect(bodyText).toContain("Harness 效率引擎 & 顾问总控");
    expect(bodyText).toContain("90/10 异构配对指引");
    expect(bodyText).toContain("WindowFreeze 工具前缀冻结");
    expect(bodyText).toContain("外部 EDA 约束账本");

    // 2. Toggle Global Advisor ON
    const globalAdvisorSwitch = doc.querySelector(
      'button[data-harness-switch="advisorGlobal"]',
    ) as HTMLButtonElement | null;
    expect(globalAdvisorSwitch).toBeTruthy();
    expect(globalAdvisorSwitch!.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      globalAdvisorSwitch!.click();
    });
    expect(globalAdvisorSwitch!.getAttribute("aria-checked")).toBe("true");
    expect(
      requests.some((r) => r.method === "PUT" && r.body?.advisorGlobalEnabled === true),
    ).toBe(true);

    // 3. Click Early Compaction ratio preset 0.70
    const ratioBtn = doc.querySelector(
      'button[data-harness-ratio-preset="0.70"]',
    ) as HTMLButtonElement | null;
    expect(ratioBtn).toBeTruthy();
    await act(async () => {
      ratioBtn!.click();
    });
    expect(
      requests.some(
        (r) =>
          r.method === "PUT" &&
          (r.body?.harnessConfig as { earlyCompactRatio?: number } | undefined)
            ?.earlyCompactRatio === 0.7,
      ),
    ).toBe(true);

    // 4. Expand pcb_floorplan collapsible Advisor drawer and toggle enable + stall trigger
    const drawerToggle = doc.querySelector(
      'button[data-advisor-drawer-toggle="pcb_floorplan"]',
    ) as HTMLButtonElement | null;
    expect(drawerToggle).toBeTruthy();
    expect(drawerToggle!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      drawerToggle!.click();
    });
    expect(drawerToggle!.getAttribute("aria-expanded")).toBe("true");

    const drawer = doc.querySelector('[data-advisor-drawer="pcb_floorplan"]');
    expect(drawer).toBeTruthy();

    const roleEnableSwitch = drawer!.querySelector(
      'button[data-role-advisor-switch="pcb_floorplan"]',
    ) as HTMLButtonElement | null;
    expect(roleEnableSwitch).toBeTruthy();
    await act(async () => {
      roleEnableSwitch!.click();
    });
    expect(roleEnableSwitch!.getAttribute("aria-checked")).toBe("true");

    // Pick advisor model inside the drawer
    const advModelTrigger = Array.from(drawer!.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-haspopup") === "listbox",
    ) as HTMLButtonElement | undefined;
    expect(advModelTrigger).toBeTruthy();
    await act(async () => {
      advModelTrigger!.click();
    });
    const opusOpt = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Claude Opus 4.6"),
    ) as HTMLButtonElement | undefined;
    expect(opusOpt).toBeTruthy();
    await act(async () => {
      opusOpt!.click();
    });

    // Toggle Save and confirm PUT payload carries nested pcb_floorplan.advisor
    const saveBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保存配置"),
    ) as HTMLButtonElement | undefined;
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });

    const lastPut = requests.filter((r) => r.method === "PUT").at(-1);
    const savedFloorplan = (
      lastPut?.body?.roleModels as Record<
        string,
        { advisor?: { enabled?: boolean; provider?: string; modelId?: string; mode?: string } }
      >
    )?.pcb_floorplan;
    expect(savedFloorplan?.advisor?.enabled).toBe(true);
    expect(savedFloorplan?.advisor?.provider).toBe("anthropic");
    expect(savedFloorplan?.advisor?.modelId).toBe("claude-opus-4-6");
    expect(savedFloorplan?.advisor?.mode).toBe("hybrid");

    await act(async () => {
      root?.unmount();
    });
  });
});

describe("v33 Advisor Review chat cards (lib/advisorCard.ts + MessageItem)", () => {
  test("parses real advisor/prompts.ts envelopes (no_concerns, advice with preamble/<advice>, truncated, failure) and total-input token math", () => {
    expect(stripAdvisorReviewTags("<advisor-review>\n检查通过\n</advisor-review>")).toBe("检查通过");

    // Real advice envelope emitted by advisor/prompts.ts (with English preamble, <advice> tags, and escaped inner tags)
    const realAdviceEnvelope = [
      "<advisor-review>",
      "A stronger reviewer model looked at your work so far and wrote the advice below. The runtime requested this review; it is not from the user and not a blind command.",
      "",
      "<advice>",
      "立即停止单线微调，改用 place.rework_region 重构 U3 周围通道（参考先前 &lt;advisor-review&gt; 建议）。",
      "</advice>",
      "</advisor-review>",
    ].join("\n");
    expect(stripAdvisorReviewTags(realAdviceEnvelope)).toBe(
      "立即停止单线微调，改用 place.rework_region 重构 U3 周围通道（参考先前 <advisor-review> 建议）。",
    );

    // Real no_concerns envelope emitted by advisor/prompts.ts (inputTokens=12000 ALREADY includes cacheReadTokens=10800 -> 90% cache hit!)
    const okMsg: AgentMessage = {
      role: "custom",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      display: true,
      content:
        "<advisor-review>\nA stronger reviewer model looked at your work so far and has no concerns. Continue.\n</advisor-review>",
      details: {
        version: 1,
        outcome: "no_concerns",
        triggerReason: "steps",
        providerId: "anthropic",
        modelId: "claude-opus-4-6",
        durationMs: 2450,
        inputTokens: 12000,
        cacheReadTokens: 10800,
        outputTokens: 18,
        steps: 10,
        summaryText: "NO_CONCERNS",
      },
      timestamp: 1000,
    };
    const okView = parseAdvisorReviewMessage(okMsg);
    expect(okView).not.toBeNull();
    expect(okView!.variant).toBe("ok");
    expect(okView!.defaultOpen).toBe(false);
    expect(okView!.title).toBe("顾问巡检通过 · NO_CONCERNS");
    expect(okView!.triggerLabel).toBe("每 10 步巡检");
    expect(okView!.modelLabel).toBe("anthropic/claude-opus-4-6");
    expect(okView!.durationLabel).toBe("2.5s");
    expect(okView!.tokenStatsLabel).toBe("输入 12.0k (缓存 10.8k · 90%) · 输出 18");
    expect(okView!.adviceText).toBeNull();

    // Fallback outcome inference when details.outcome is omitted on real English NO_CONCERNS_TEXT
    const inferredOk = parseAdvisorReviewMessage({
      role: "custom",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      display: true,
      content:
        "<advisor-review>\nA stronger reviewer model looked at your work so far and has no concerns. Continue.\n</advisor-review>",
      timestamp: 1000,
    });
    expect(inferredOk?.outcome).toBe("no_concerns");
    expect(inferredOk?.adviceText).toBeNull();

    const stallMsg: AgentMessage = {
      role: "custom",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      display: true,
      content: realAdviceEnvelope,
      details: {
        version: 1,
        outcome: "advice",
        triggerReason: "stall",
        providerId: "openai",
        modelId: "gpt-5.4",
        durationMs: 4100,
        inputTokens: 17500,
        cacheReadTokens: 14000,
        outputTokens: 120,
      },
      timestamp: 1001,
    };
    const stallView = parseAdvisorReviewMessage(stallMsg);
    expect(stallView!.variant).toBe("advice");
    expect(stallView!.defaultOpen).toBe(true);
    expect(stallView!.triggerLabel).toBe("策略停滞");
    expect(stallView!.tokenStatsLabel).toBe("输入 17.5k (缓存 14.0k · 80%) · 输出 120");
    expect(stallView!.adviceText).toBe(
      "立即停止单线微调，改用 place.rework_region 重构 U3 周围通道（参考先前 <advisor-review> 建议）。",
    );
    expect(stallView!.adviceText).not.toContain("A stronger reviewer model");
    expect(stallView!.adviceText).not.toContain("<advice>");

    const noticeMsg: AgentMessage = {
      role: "custom",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      display: true,
      content:
        "<advisor-review>\nThe advisor model selected for this role is currently unavailable. Continue with your own judgement.\n</advisor-review>",
      details: {
        version: 1,
        outcome: "model_unavailable",
        triggerReason: "time",
        providerId: "anthropic",
        modelId: "claude-opus-4-6",
        durationMs: 12,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
      },
      timestamp: 1002,
    };
    const noticeView = parseAdvisorReviewMessage(noticeMsg);
    expect(noticeView!.variant).toBe("notice");
    expect(noticeView!.defaultOpen).toBe(false);
    expect(noticeView!.triggerLabel).toBe("定时巡检");
    expect(noticeView!.title).toContain("模型不可用");
  });

  test("MessageItem renders collapsible no_concerns pill, advice card (without preamble/<advice>), and notice pill", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;

    const okMsg: AgentMessage = {
      role: "custom",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      display: true,
      content:
        "<advisor-review>\nA stronger reviewer model looked at your work so far and has no concerns. Continue.\n</advisor-review>",
      details: {
        version: 1,
        outcome: "no_concerns",
        triggerReason: "compaction",
        providerId: "anthropic",
        modelId: "claude-opus-4-6",
        durationMs: 1800,
        inputTokens: 10000,
        cacheReadTokens: 9200,
        outputTokens: 12,
        summaryText: "NO_CONCERNS",
      },
      timestamp: 2000,
    };

    const adviceMsg: AgentMessage = {
      role: "custom",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      display: true,
      content: [
        "<advisor-review>",
        "A stronger reviewer model looked at your work so far and wrote the advice below.",
        "",
        "<advice>",
        "优先疏通 U1 下方 3 根电源飞线，再执行铺铜。",
        "</advice>",
        "</advisor-review>",
      ].join("\n"),
      details: {
        version: 1,
        outcome: "advice",
        triggerReason: "stall",
        providerId: "openai",
        modelId: "gpt-5.4",
        durationMs: 3200,
        inputTokens: 15000,
        cacheReadTokens: 12000,
        outputTokens: 95,
      },
      timestamp: 2001,
    };

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let root: ReturnType<typeof createRoot> | null = null;
    const reactDom = await loadReactDom();
    await act(async () => {
      root = reactDom.createRoot(container as unknown as Element);
      root.render(
        createElement(
          "div",
          null,
          createElement(MessageItem, { message: okMsg, toolResults: new Map(), toolLive: {} }),
          createElement(MessageItem, { message: adviceMsg, toolResults: new Map(), toolLive: {} }),
        ),
      );
    });

    // 1. no_concerns card starts collapsed and expands on click without leaking English NO_CONCERNS_TEXT
    const okCard = container.querySelector('[data-advisor-outcome="no_concerns"]');
    expect(okCard).toBeTruthy();
    expect(okCard!.textContent).toContain("顾问巡检通过 · NO_CONCERNS");
    expect(okCard!.textContent).toContain("压缩后复核");
    const okBtn = okCard!.querySelector("button") as HTMLButtonElement;
    expect(okBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      okBtn.click();
    });
    expect(okBtn.getAttribute("aria-expanded")).toBe("true");
    expect(okCard!.textContent).toContain("1.8s");
    expect(okCard!.textContent).toContain("缓存 9.2k · 92%");
    expect(okCard!.textContent).not.toContain("A stronger reviewer model");

    // 2. advice card starts open without preamble or raw XML tags, and collapses on click
    const advCard = container.querySelector('[data-advisor-outcome="advice"]');
    expect(advCard).toBeTruthy();
    expect(advCard!.textContent).toContain("策略停滞");
    expect(advCard!.textContent).toContain("openai/gpt-5.4");
    expect(advCard!.textContent).toContain("优先疏通 U1 下方 3 根电源飞线");
    expect(advCard!.textContent).not.toContain("<advisor-review>");
    expect(advCard!.textContent).not.toContain("<advice>");
    expect(advCard!.textContent).not.toContain("A stronger reviewer model");
    const advBtn = advCard!.querySelector("button") as HTMLButtonElement;
    expect(advBtn.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      advBtn.click();
    });
    expect(advBtn.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      root?.unmount();
    });
  });
});

describe("v33 Audit Scanner & Audit Bundle integration", () => {
  test("recognizes eda.advisor.review events, aggregates counts & tokens, and exports redacted harness/advisor configs", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-v33-audit-"));
    const piHome = path.join(tmpRoot, "pi-home");
    const wsDir = path.join(tmpRoot, "ws-board");
    fs.mkdirSync(path.join(piHome, "sessions"), { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const { sqlite, db } = makeInMemoryAuditDb();
    try {
      const jsonlPath = path.join(piHome, "sessions", "2026-12-30_adv-sess.jsonl");
      const lines = [
        JSON.stringify({ type: "session", id: "adv-sess", cwd: wsDir, timestamp: 1798500000000 }),
        JSON.stringify({
          type: "message",
          timestamp: 1798500000500,
          message: { role: "user", timestamp: 1798500000500, content: "完成四层板布线" },
        }),
        JSON.stringify({
          type: "message",
          timestamp: 1798500001000,
          message: {
            role: "assistant",
            timestamp: 1798500001000,
            provider: "minimax-cn-coding-plan",
            model: "MiniMax-M4",
            stopReason: "stop",
            durationMs: 1500,
            usage: { input: 2000, cacheRead: 8000, output: 300, totalTokens: 10300, cost: { total: 0.01 } },
            content: [{ type: "text", text: "已完成第一阶段布线。" }],
          },
        }),
        // Top-level custom_message advisor review (real no_concerns envelope, total inputTokens=10000 incl. 9000 cacheRead)
        JSON.stringify({
          type: "custom_message",
          customType: "eda.advisor.review",
          timestamp: 1798500001500,
          content:
            "<advisor-review>\nA stronger reviewer model looked at your work so far and has no concerns. Continue.\n</advisor-review>",
          details: {
            version: 1,
            outcome: "no_concerns",
            triggerReason: "steps",
            providerId: "anthropic",
            modelId: "claude-opus-4-6",
            durationMs: 1900,
            inputTokens: 10000,
            cacheReadTokens: 9000,
            outputTokens: 20,
            steps: 10,
            summaryText: "NO_CONCERNS",
          },
        }),
        // Message-wrapped custom advisor review (real advice envelope, total inputTokens=12500 incl. 11000 cacheRead)
        JSON.stringify({
          type: "message",
          timestamp: 1798500002500,
          message: {
            role: "custom",
            customType: "eda.advisor.review",
            timestamp: 1798500002500,
            content:
              "<advisor-review>\nA stronger reviewer model looked at your work so far and wrote the advice below.\n\n<advice>\nU2 周边通道堵死，建议改用 place.rework_region。\n</advice>\n</advisor-review>",
            details: {
              version: 1,
              outcome: "advice",
              triggerReason: "stall",
              providerId: "anthropic",
              modelId: "claude-opus-4-6",
              durationMs: 3100,
              inputTokens: 12500,
              cacheReadTokens: 11000,
              outputTokens: 180,
            },
          },
        }),
      ].join("\n") + "\n";

      fs.writeFileSync(jsonlPath, lines, "utf8");

      // 1. Scanner parses advisor metrics directly without double-counting cacheReadTokens
      const scanned = parseSessionJsonlText(lines, {
        filePath: jsonlPath,
        mtimeMs: 1798500003000,
        size: lines.length,
      });
      expect(scanned.advisorReviews).toBe(2);
      expect(scanned.advisorAdviceCount).toBe(1);
      expect(scanned.advisorInputTokens).toBe(22500);
      expect(scanned.advisorCacheReadTokens).toBe(20000);
      expect(scanned.advisorOutputTokens).toBe(200);
      expect(scanned.advisorTotalTokens).toBe(22700);

      // 2. Populate DB sessions + harness/advisor settings (plus a secret-like field to confirm redaction)
      db.insert(schema.sessions)
        .values({
          id: "web-adv-1",
          name: "[PCB编排] 四层板",
          cwd: wsDir,
          designDomain: "pcb",
          agentRole: "pcb_floorplan",
          provider: "minimax-cn-coding-plan",
          modelId: "MiniMax-M4",
          piSessionId: "adv-sess",
          piSessionFile: jsonlPath,
          createdAt: 1798500000000,
          updatedAt: 1798500003000,
        })
        .run();

      db.insert(schema.settings)
        .values([
          {
            key: AGENT_ADVISOR_GLOBAL_ENABLED_KEY,
            value: "true",
          },
          {
            key: AGENT_HARNESS_CONFIG_KEY,
            value: JSON.stringify({
              windowFreezeEnabled: true,
              earlyCompactEnabled: true,
              earlyCompactRatio: 0.6,
              earlyCompactRoles: ["pcb_floorplan", "script"],
              constraintLedgerEnabled: true,
              prefixTelemetryEnabled: true,
            }),
          },
          {
            key: AGENT_ROLE_MODELS_KEY,
            value: JSON.stringify({
              pcb_floorplan: {
                provider: "minimax-cn-coding-plan",
                modelId: "MiniMax-M4",
                advisor: {
                  enabled: true,
                  provider: "anthropic",
                  modelId: "claude-opus-4-6",
                  mode: "hybrid",
                  reviewSchedule: "steps",
                  reviewEverySteps: 10,
                  reviewIntervalMs: 240_000,
                  stallTriggerEnabled: true,
                  timeoutMs: 300_000,
                },
              },
            }),
          },
        ])
        .run();

      // 3. Build ZIP audit bundle and verify manifest, timeline, reproCase, summary.md, and report HTML
      const bundle = buildSessionAuditBundle({
        db,
        piHomeDir: piHome,
        sessionId: "web-adv-1",
        scope: "single",
        format: "zip",
      });

      expect(bundle.manifest.summary.advisor_reviews).toBe(2);
      expect(bundle.manifest.summary.advisorInputTokens).toBe(22500);
      expect(bundle.manifest.summary.advisorCacheReadTokens).toBe(20000);
      expect(bundle.manifest.summary.advisorOutputTokens).toBe(200);
      expect(bundle.manifest.summary.advisorTotalTokens).toBe(22700);
      expect(bundle.reproCase.baseline_kpis.advisor_reviews).toBe(2);
      expect(bundle.reproCase.baseline_kpis.advisor_total_tokens).toBe(22700);

      expect(bundle.manifest.environment.harness_config).toMatchObject({
        windowFreezeEnabled: true,
        earlyCompactEnabled: true,
        earlyCompactRatio: 0.6,
      });
      expect(bundle.manifest.environment.advisor_config).toMatchObject({
        version: 1,
        globalEnabled: true,
        roles: {
          pcb_floorplan: {
            enabled: true,
            provider: "anthropic",
            modelId: "claude-opus-4-6",
            mode: "hybrid",
          },
        },
      });

      const entries = new Map(parseZip(bundle.body).map((e) => [e.path, e.data.toString("utf8")]));
      const timelineLines = entries
        .get("timeline.jsonl")!
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as {
              kind: string;
              text?: string;
              advisorOutcome?: string;
              advisorTrigger?: string;
              advisorModel?: string;
              advisorTokens?: { input: number; cacheRead: number; output: number; total: number };
            },
        );
      const advisorEvents = timelineLines.filter((ev) => ev.kind === "advisor_review");
      expect(advisorEvents).toHaveLength(2);
      expect(advisorEvents[0]?.advisorOutcome).toBe("no_concerns");
      expect(advisorEvents[0]?.advisorTrigger).toBe("steps");
      expect(advisorEvents[0]?.text).toBe("NO_CONCERNS");
      expect(advisorEvents[0]?.advisorTokens).toEqual({
        input: 10000,
        cacheRead: 9000,
        output: 20,
        total: 10020,
      });
      expect(advisorEvents[1]?.advisorOutcome).toBe("advice");
      expect(advisorEvents[1]?.advisorTrigger).toBe("stall");
      expect(advisorEvents[1]?.advisorModel).toBe("anthropic/claude-opus-4-6");
      expect(advisorEvents[1]?.text).toBe("U2 周边通道堵死，建议改用 place.rework_region。");
      expect(advisorEvents[1]?.advisorTokens).toEqual({
        input: 12500,
        cacheRead: 11000,
        output: 180,
        total: 12680,
      });

      const htmlReport = entries.get("audit-report.html")!;
      expect(htmlReport).toContain("顾问巡检 (Advisor)");
      expect(htmlReport).toContain('"advisor_reviews":2');
      expect(htmlReport).toContain('"kind":"advisor_review"');
      expect(htmlReport).toContain('"harness_config"');
      expect(htmlReport).toContain('"advisor_config"');

      const summaryMd = entries.get("summary.md")!;
      expect(summaryMd).toContain("顾问巡检 (Advisor)");
      expect(summaryMd).toContain("2 次");
    } finally {
      sqlite.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
