import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { renderToString } from "react-dom/server";
import type { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { cleanupDbs, freshDb } from "./helpers/test-env";
import {
  DEFAULT_ASK_USER_AFK_SETTINGS,
  MAX_AFK_TIMEOUT_SEC,
  MIN_AFK_TIMEOUT_SEC,
  buildAutoAnswerPayloadForDialog,
  resolveRecommendedSelection,
  sanitizeAskUserAfkSettings,
} from "@/lib/ask-user-afk";
import { readAskUserAfkSettings, writeAskUserAfkSettings } from "@/lib/control/afkSettings";
import { getDb } from "@/lib/db";
import { applySessionEvent, createProjector, pushPiEvent } from "@/lib/control/projector";
import { pauseDialogAfk, subscribe, syncAskUserAfkSettings } from "@/lib/pi/manager";
import { AfkSettingsSection } from "@/components/AfkSettingsSection";
import { DialogModal } from "@/components/Overlays";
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

let activeWin: Window | null = null;

afterEach(async () => {
  syncAskUserAfkSettings({ ...DEFAULT_ASK_USER_AFK_SETTINGS });
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
  await cleanupDbs();
});

describe("ask_user AFK settings & recommended option resolution", () => {
  test("defaults to disabled and 60s and clamps out-of-range timeouts", () => {
    expect(DEFAULT_ASK_USER_AFK_SETTINGS).toEqual({ enabled: false, timeoutSec: 60 });
    expect(sanitizeAskUserAfkSettings(null)).toEqual({ enabled: false, timeoutSec: 60 });
    expect(sanitizeAskUserAfkSettings({ enabled: true, timeoutSec: 1 })).toEqual({
      enabled: true,
      timeoutSec: MIN_AFK_TIMEOUT_SEC,
    });
    expect(sanitizeAskUserAfkSettings({ enabled: true, timeoutSec: 99999 })).toEqual({
      enabled: true,
      timeoutSec: MAX_AFK_TIMEOUT_SEC,
    });
    expect(sanitizeAskUserAfkSettings({ enabled: true, timeoutSec: 45.4 })).toEqual({
      enabled: true,
      timeoutSec: 45,
    });
  });

  test("resolves recommended options from explicit field, inline tags, or first option fallback", () => {
    // 1. Explicit recommended string (case/tag tolerant)
    expect(
      resolveRecommendedSelection({
        options: ["LDO 3.3V", "DC-DC 3.3V（高效率）"],
        recommended: "DC-DC 3.3V（高效率）",
        multi_select: false,
      }),
    ).toEqual(["DC-DC 3.3V（高效率）"]);

    // 2. Explicit multi_select array
    expect(
      resolveRecommendedSelection({
        options: ["USB-C", "SWD", "UART"],
        recommended: ["USB-C", "SWD"],
        multi_select: true,
      }),
    ).toEqual(["USB-C", "SWD"]);

    // 3. Text marker `(推荐)` or `(Recommended)` when `recommended` is omitted
    expect(
      resolveRecommendedSelection({
        options: ["方案 A", "方案 B（推荐）", "方案 C"],
        multi_select: false,
      }),
    ).toEqual(["方案 B（推荐）"]);

    expect(
      resolveRecommendedSelection({
        options: ["Option A", "(Recommended) Option B"],
        multi_select: false,
      }),
    ).toEqual(["(Recommended) Option B"]);

    // 4. Fallback to first option when nothing is marked
    expect(
      resolveRecommendedSelection({
        options: ["首选项", "备选项"],
        multi_select: false,
      }),
    ).toEqual(["首选项"]);
  });

  test("buildAutoAnswerPayloadForDialog builds responses for ask_user batch, select, and confirm; ignores free-text input", () => {
    const batchDialog: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "dlg-batch",
      method: "editor",
      title: "关键参数确认",
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "关键参数确认",
        questions: [
          {
            id: "q1",
            question: "板厚？",
            options: ["1.0mm", "1.6mm（推荐）"],
            recommended: "1.6mm（推荐）",
          },
          {
            id: "q2",
            question: "接口？",
            options: ["Type-C", "Micro-USB"],
          },
        ],
      }),
    };
    const builtBatch = buildAutoAnswerPayloadForDialog(batchDialog);
    expect(builtBatch).not.toBeNull();
    const parsed = JSON.parse(builtBatch!.value ?? "{}");
    expect(parsed.answers).toEqual([
      { id: "q1", question: "板厚？", selected: ["1.6mm（推荐）"] },
      { id: "q2", question: "接口？", selected: ["Type-C"] },
    ]);
    expect(parsed.note).toContain("挂机模式");

    expect(
      buildAutoAnswerPayloadForDialog({
        method: "select",
        options: ["Keep", "Replace (Recommended)"],
      }),
    ).toEqual({
      value: "Replace (Recommended)",
      summary: "Replace (Recommended)",
    });

    expect(
      buildAutoAnswerPayloadForDialog({
        method: "confirm",
        title: "Apply patch?",
      }),
    ).toEqual({
      confirmed: true,
      summary: "Apply patch?（确认）",
    });

    expect(
      buildAutoAnswerPayloadForDialog({
        method: "input",
        title: "Enter serial number",
      }),
    ).toBeNull();
  });

  test("persists AFK settings in SQLite settings table", async () => {
    await freshDb();
    const db = await getDb();
    expect(readAskUserAfkSettings(db)).toEqual({ enabled: false, timeoutSec: 60 });

    const updated = writeAskUserAfkSettings(db, { enabled: true, timeoutSec: 90 });
    expect(updated).toEqual({ enabled: true, timeoutSec: 90 });
    expect(readAskUserAfkSettings(db)).toEqual({ enabled: true, timeoutSec: 90 });

    const patched = writeAskUserAfkSettings(db, { enabled: false });
    expect(patched).toEqual({ enabled: false, timeoutSec: 90 });
  });

  test("projector removes resolved dialogs and updates afkDeadline cleanly", () => {
    const p = createProjector();
    const req = {
      type: "extension_ui_request",
      id: "d-afk",
      method: "select",
      title: "Choose option",
      options: ["A", "B (推荐)"],
      afkDeadline: 1_700_000_060_000,
    };
    pushPiEvent(p, req);
    expect(p.view.dialogs).toHaveLength(1);
    expect(p.view.dialogs[0]?.afkDeadline).toBe(1_700_000_060_000);

    const upd = pushPiEvent(p, {
      type: "extension_ui_afk",
      id: "d-afk",
      autoConfirmAt: null,
    });
    expect(upd).toEqual([{ type: "dialog.afk_updated", id: "d-afk", autoConfirmAt: null }]);
    expect(p.view.dialogs[0]?.afkDeadline).toBeNull();

    const resolved = pushPiEvent(p, {
      type: "extension_ui_resolved",
      id: "d-afk",
      auto: true,
      summary: "B (推荐)",
    });
    expect(resolved).toEqual([
      { type: "dialog.resolved", id: "d-afk" },
      { type: "notify", kind: "info", message: "挂机模式已自动采纳推荐选项：B (推荐)" },
    ]);
    expect(p.view.dialogs).toHaveLength(0);

    const nextView = applySessionEvent(
      { ...p.view, dialogs: [req as unknown as ExtensionUiRequest] },
      { type: "dialog.resolved", id: "d-afk" },
    );
    expect(nextView.dialogs).toHaveLength(0);
  });

  test("manager pauseDialogAfk stops countdown and emits extension_ui_afk null", () => {
    const webId = `test-afk-${Date.now()}`;
    const events: Array<Record<string, unknown>> = [];
    const unsub = subscribe(webId, (ev) => events.push(ev));

    const entry = (globalThis as unknown as {
      __pinionManaged?: Map<string, { pendingDialogs: Map<string, Record<string, unknown>> }>;
    }).__pinionManaged?.get(webId);
    expect(entry).toBeDefined();

    const dialogEv = {
      type: "extension_ui_request",
      id: "dlg-pause-1",
      method: "select",
      title: "Select",
      options: ["Opt 1"],
    };
    entry!.pendingDialogs.set("dlg-pause-1", dialogEv);

    syncAskUserAfkSettings({ enabled: true, timeoutSec: 60 });
    expect(events.some((e) => e.type === "extension_ui_afk" && typeof e.autoConfirmAt === "number")).toBe(
      true,
    );

    const paused = pauseDialogAfk(webId, "dlg-pause-1");
    expect(paused).toBe(true);
    const last = events[events.length - 1];
    expect(last).toEqual({
      type: "extension_ui_afk",
      id: "dlg-pause-1",
      autoConfirmAt: null,
    });

    unsub();
  });

  test("AfkSettingsSection renders default OFF switch and 60s presets", () => {
    const html = renderToString(
      createElement(I18nProvider, null, createElement(AfkSettingsSection)),
    );
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('value="60"');
    expect(html).toContain("60s");
    expect(html).toContain("15s");
    expect(html).toContain("300s");
  });

  test("DialogModal renders recommended badge, countdown, and pauses AFK on interaction", async () => {
    clearDomGlobals();
    const win = installDom();
    activeWin = win;
    const doc = win.document as unknown as Document;
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const pausedIds: string[] = [];
    const dialog: ExtensionUiRequest = {
      type: "extension_ui_request",
      id: "dlg-ui-afk",
      method: "editor",
      title: "电源拓扑确认",
      afkDeadline: Date.now() + 45_000,
      prefill: JSON.stringify({
        __eda_ask_user_v1: true,
        title: "电源拓扑确认",
        questions: [
          {
            id: "q1",
            question: "降压芯片选择？",
            options: ["SY8089A", "TPS62130"],
            recommended: "TPS62130",
          },
        ],
      }),
    };

    const reactDom = await loadReactDom();
    let root: ReturnType<typeof createRoot> | null = null;
    try {
      await act(async () => {
        root = reactDom.createRoot(container as unknown as Element);
        root.render(
          createElement(
            I18nProvider,
            null,
            createElement(DialogModal, {
              dialog,
              onAnswer: () => {},
              onPauseAfk: (id) => pausedIds.push(id),
            }),
          ) as never,
        );
      });

      const text = doc.body.textContent ?? "";
      expect(text).toContain("推荐");
      expect(text).toContain("挂机");

      const optBtn = Array.from(doc.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("TPS62130"),
      ) as HTMLElement | undefined;
      expect(optBtn).toBeDefined();

      await act(async () => {
        optBtn!.click();
      });
      expect(pausedIds).toEqual(["dlg-ui-afk"]);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });
});
