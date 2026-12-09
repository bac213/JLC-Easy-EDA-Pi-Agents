/**
 * ACK attention system: state projection, alert derivation, diffing,
 * preferences parsing, and sidebar alert strip rendering.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  DEFAULT_ATTENTION_PREFS,
  deriveAlerts,
  formatWait,
  newKeys,
  parseAttentionPrefs,
  pendingDialogKeys,
} from "@/lib/attention";
import {
  sessionProcessStates,
  type ProjectInfo,
  type RunningProcessInfo,
  type SessionListItem,
} from "@/lib/control/types";
import { AttentionStrip } from "@/components/AttentionStrip";
import { AttentionSettingsSection } from "@/components/AttentionSettingsSection";
import { ProcessPanel } from "@/components/ProcessPanel";
import { Sidebar } from "@/components/Sidebar";

const now = Date.now();

function proc(over: Partial<RunningProcessInfo>): RunningProcessInfo {
  return {
    sessionId: "s-1",
    kind: "session",
    name: "Session 1",
    cwd: "/work/a",
    pid: 100,
    busy: true,
    startedAt: now - 60_000,
    lastActivity: now,
    ...over,
  };
}

function session(over: Partial<SessionListItem> & { id: string; name: string }): SessionListItem {
  return {
    cwd: "/work/a",
    provider: null,
    modelId: null,
    thinkingLevel: null,
    piSessionId: null,
    piSessionFile: null,
    createdAt: now - 60_000,
    updatedAt: now,
    lastTurnMs: null,
    preview: null,
    messageCount: 1,
    ...over,
  };
}

describe("sessionProcessStates with pendingDialogs", () => {
  test("promotes sessions with pending dialogs to awaiting", () => {
    const states = sessionProcessStates([
      proc({
        sessionId: "s-ack",
        busy: true,
        pendingDialogs: [{ id: "d1", method: "select", title: "Pick switch", since: now - 5_000 }],
      }),
      proc({ sessionId: "s-work", busy: true, pendingDialogs: [] }),
      proc({ sessionId: "s-idle", busy: false }),
      proc({ sessionId: null, kind: "server" }),
    ]);
    expect(states).toEqual({
      "s-ack": "awaiting",
      "s-work": "working",
      "s-idle": "idle",
    });
  });
});

describe("attention alert derivation and diffing", () => {
  test("derives alerts sorted oldest-first with parent/role metadata", () => {
    const sessions = [
      session({ id: "parent", name: "编排-看看555", agentRole: "orchestrator" }),
      session({
        id: "child",
        name: "T1-power 选型",
        agentRole: "selection",
        parentSessionId: "parent",
      }),
      session({ id: "other", name: "审计会话", agentRole: "audit" }),
    ];
    const procs = [
      proc({
        sessionId: "other",
        name: "fallback-other",
        pendingDialogs: [{ id: "d-new", method: "confirm", title: "应用自动布线？", since: now - 5_000 }],
      }),
      proc({
        sessionId: "child",
        name: "fallback-child",
        pendingDialogs: [
          { id: "d-2", method: "select", title: "第二题", since: now - 10_000 },
          { id: "d-1", method: "select", title: "总开关电流等级选择", since: now - 30_000 },
        ],
      }),
      proc({ sessionId: "parent", pendingDialogs: [] }),
    ];

    const alerts = deriveAlerts(procs, sessions);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({
      key: "child:d-1",
      sessionId: "child",
      sessionName: "T1-power 选型",
      role: "selection",
      parentName: "编排-看看555",
      title: "总开关电流等级选择",
      count: 2,
    });
    expect(alerts[1]).toMatchObject({
      key: "other:d-new",
      sessionId: "other",
      sessionName: "审计会话",
      role: "audit",
      parentName: null,
      count: 1,
    });
  });

  test("pendingDialogKeys & newKeys detect only newly arrived dialogs", () => {
    const prev = pendingDialogKeys([
      proc({
        sessionId: "a",
        pendingDialogs: [{ id: "d1", method: "select", title: "Q1", since: now }],
      }),
    ]);
    const next = pendingDialogKeys([
      proc({
        sessionId: "a",
        pendingDialogs: [
          { id: "d1", method: "select", title: "Q1", since: now },
          { id: "d2", method: "confirm", title: "Q2", since: now + 1000 },
        ],
      }),
      proc({
        sessionId: "b",
        pendingDialogs: [{ id: "d3", method: "input", title: "Q3", since: now + 2000 }],
      }),
    ]);
    expect(newKeys(prev, next).sort()).toEqual(["a:d2", "b:d3"]);
  });

  test("parseAttentionPrefs validates and clamps volume", () => {
    expect(parseAttentionPrefs(null)).toEqual(DEFAULT_ATTENTION_PREFS);
    expect(parseAttentionPrefs("{bad json")).toEqual(DEFAULT_ATTENTION_PREFS);
    expect(
      parseAttentionPrefs(
        JSON.stringify({ sound: false, volume: 2.5, repeat: true, desktop: true, titleBadge: false }),
      ),
    ).toEqual({
      sound: false,
      volume: 1,
      repeat: true,
      desktop: true,
      titleBadge: false,
    });
  });

  test("formatWait renders seconds, minutes, and hours", () => {
    expect(formatWait(0)).toBe("0s");
    expect(formatWait(42_000)).toBe("42s");
    expect(formatWait(185_000)).toBe("3m");
    expect(formatWait(3_900_000)).toBe("1h 05m");
  });
});

describe("AttentionStrip & Sidebar ACK markers", () => {
  test("AttentionStrip renders nothing when empty and cards when alerts exist", () => {
    expect(
      renderToString(
        createElement(AttentionStrip, {
          alerts: [],
          onOpen: () => {},
          onDismiss: () => {},
        }),
      ),
    ).toBe("");

    const html = renderToString(
      createElement(AttentionStrip, {
        alerts: [
          {
            key: "s-sub:d1",
            sessionId: "s-sub",
            dialogId: "d1",
            sessionName: "T1-power 选型",
            role: "selection",
            parentName: "编排-看看555",
            title: "总开关电流等级选择",
            method: "select",
            count: 2,
            since: now - 15_000,
          },
        ],
        onOpen: () => {},
        onDismiss: () => {},
      }),
    );
    expect(html).toContain("T1-power 选型");
    expect(html).toContain("编排-看看555");
    expect(html).toContain("总开关电流等级选择");
    expect(html).toContain("ack-strip");
    expect(html).toContain("ack-ping");
  });

  test("Sidebar renders ACK strip and awaiting markers", () => {
    const project: ProjectInfo = {
      path: "/work/a",
      name: "看看555",
      pinned: true,
      missing: false,
      sessionCount: 2,
      updatedAt: now,
    };
    const sessions = [
      session({ id: "root", name: "编排-看看555", agentRole: "orchestrator" }),
      session({ id: "sub", name: "T1-power", agentRole: "selection", parentSessionId: "root" }),
    ];
    const alerts = deriveAlerts(
      [
        proc({
          sessionId: "sub",
          pendingDialogs: [{ id: "d1", method: "select", title: "请确认主开关拓扑", since: now - 8_000 }],
        }),
      ],
      sessions,
    );
    const html = renderToString(
      createElement(Sidebar, {
        sessions,
        projects: [project],
        activeId: "root",
        open: true,
        processStates: { root: "idle", sub: "awaiting" },
        alerts,
        onDismissAlert: () => {},
        onClose: () => {},
        onSelect: () => {},
        onNew: () => {},
        onNewInProject: () => {},
        onDelete: () => {},
        onPinProject: async () => null,
        onUnpinProject: () => {},
      }),
    );
    expect(html).toContain("请确认主开关拓扑");
    expect(html).toContain("ack-strip");
    expect(html).toContain("ack-row");
  });

  test("AttentionStrip supports floating variant and collapses overflow beyond 3 cards", () => {
    const alerts = [1, 2, 3, 4].map((n) => ({
      key: `s-${n}:d-${n}`,
      sessionId: `s-${n}`,
      dialogId: `d-${n}`,
      sessionName: `Session ${n}`,
      role: "selection",
      parentName: null,
      title: `Question ${n}`,
      method: "select",
      count: 1,
      since: now - n * 5_000,
    }));
    const html = renderToString(
      createElement(AttentionStrip, {
        alerts,
        variant: "floating",
        onOpen: () => {},
        onDismiss: () => {},
      }),
    );
    expect(html).toContain("Session 1");
    expect(html).toContain("Session 3");
    expect(html).not.toContain("Session 4");
    expect(html).toContain("+1");
  });

  test("AttentionSettingsSection renders sound, volume, repeat, desktop and title controls", () => {
    const html = renderToString(createElement(AttentionSettingsSection));
    expect(html).toContain('role="switch"');
    expect(html).toContain('type="range"');
    expect(html).toContain("确认提醒");
    expect(html).toContain("试听");
  });

  test("ProcessPanel marks processes blocked on pendingDialogs with awaiting badge", () => {
    const html = renderToString(
      createElement(ProcessPanel, {
        processes: [
          proc({
            sessionId: "s-ack",
            name: "T1-power 选型",
            pendingDialogs: [{ id: "d1", method: "select", title: "确认主开关电流等级", since: now - 4_000 }],
          }),
        ],
        limits: { maxProcesses: 10, idleTimeoutMs: 900_000 },
        onStop: () => {},
        onOpenSession: () => {},
        onRefresh: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("待确认");
    expect(html).toContain("确认主开关电流等级");
    expect(html).toContain("去处理");
  });
});
