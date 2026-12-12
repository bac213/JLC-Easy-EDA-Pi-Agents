/**
 * M2-B — 文件级合并工作台 (UI).
 *
 * Covers the pure contract (four-state comparison, the daemon's own choice
 * defaults, apply results, copy in both locales) and the happy-dom flows only
 * a click can prove: per-file decisions, 「确认合并」 posting the choices, the
 * commit plus gate it reports back, and the migration wizard's third policy.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { EdaMergeWorkbench } from "@/components/EdaMergeWorkbench";
import { MigrationModal } from "@/components/MigrationModal";
import {
  MERGE_FILE_STATUS_LABEL_KEY,
  MERGE_SESSION_STATUS_LABEL_KEY,
  defaultMergeChoice,
  emptyMergeComparison,
  isMergeSelectable,
  mergeChoicePlan,
  mergeIncomingPaths,
  normalizeMergeApply,
  normalizeMergeComparison,
  normalizeMergeFileDiff,
  normalizeMergeSessions,
} from "@/lib/eda/merge";
import { MESSAGES } from "@/lib/i18n";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const FILES = [
  {
    relPath: "pcb/Board.epcb2",
    fileType: "pcb",
    status: "changed",
    noiseOnly: false,
    localSize: 10,
    incomingSize: 12,
    semanticSummary: { added: 1, removed: 0, moved: 0, modified: 0, noiseFilteredCount: 0 },
  },
  {
    relPath: "pcb/New.epcb2",
    fileType: "pcb",
    status: "only-incoming",
    noiseOnly: false,
    localSize: null,
    incomingSize: 8,
    semanticSummary: null,
  },
  {
    relPath: "sch/Main/LocalOnly.esch2",
    fileType: "sch",
    status: "only-local",
    noiseOnly: false,
    localSize: 6,
    incomingSize: null,
    semanticSummary: null,
  },
  {
    relPath: "sch/Main/P1.esch2",
    fileType: "sch",
    status: "identical",
    noiseOnly: true,
    localSize: 6,
    incomingSize: 6,
    semanticSummary: { added: 0, removed: 0, moved: 0, modified: 0, noiseFilteredCount: 1 },
  },
];

/* ── pure contract ─────────────────────────────────────────────────── */

describe("M2-B merge contract", () => {
  test("the comparison normalizer keeps four states and tolerates thin payloads", () => {
    expect(normalizeMergeComparison(null)).toEqual(emptyMergeComparison(null));

    const comparison = normalizeMergeComparison({
      ok: true,
      sessionId: "ms-1",
      name: "Board",
      status: "ready",
      localDir: "/local",
      incomingDir: "/incoming",
      files: FILES,
      counts: { changed: 1, onlyLocal: 1, onlyIncoming: 1, identical: 1 },
      total: 4,
      truncated: false,
    });
    expect(comparison.files.map((file) => file.status)).toEqual([
      "changed",
      "only-incoming",
      "only-local",
      "identical",
    ]);
    expect(comparison.files[0]!.semanticSummary!.added).toBe(1);
    expect(comparison.files[3]!.noiseOnly).toBe(true);
    expect(comparison.counts).toEqual({
      changed: 1,
      onlyLocal: 1,
      onlyIncoming: 1,
      identical: 1,
    });
    expect(comparison.total).toBe(4);
    // A nameless row still renders instead of throwing mid-render.
    expect(normalizeMergeComparison({ files: [{}] }).files[0]!.relPath).toBe("file:0");
  });

  test("defaults follow the daemon and never write only-local or identical files", () => {
    const files = normalizeMergeComparison({ files: FILES }).files;

    expect(isMergeSelectable("only-local")).toBe(false);
    expect(isMergeSelectable("identical")).toBe(false);
    expect(defaultMergeChoice("changed")).toBe("local");
    expect(defaultMergeChoice("only-incoming")).toBe("incoming");

    expect(mergeChoicePlan(files)).toEqual({
      "pcb/Board.epcb2": "local",
      "pcb/New.epcb2": "incoming",
    });
    expect(mergeIncomingPaths(files)).toEqual(["pcb/New.epcb2"]);
    expect(mergeIncomingPaths(files, { "pcb/Board.epcb2": "incoming" })).toEqual([
      "pcb/Board.epcb2",
      "pcb/New.epcb2",
    ]);
    // A decision on a file that is never written is ignored.
    expect(mergeChoicePlan(files, { "sch/Main/LocalOnly.esch2": "incoming" })).toEqual({
      "pcb/Board.epcb2": "local",
      "pcb/New.epcb2": "incoming",
    });
  });

  test("sessions, file diffs and apply results normalise", () => {
    expect(normalizeMergeSessions([{ id: "ms-1", name: "Board", status: "merged" }, {}])).toHaveLength(1);

    const diff = normalizeMergeFileDiff({
      ok: true,
      relPath: "pcb/Board.epcb2",
      status: "changed",
      localExists: true,
      incomingExists: true,
      diff: {
        relPath: "pcb/Board.epcb2",
        kind: "eda-semantic",
        summary: {
          added: 1,
          removed: 0,
          moved: 0,
          modified: 0,
          unchanged: 4,
          noiseFilteredCount: 0,
          byCategory: { routing: 1 },
        },
        changes: [
          {
            id: "v1",
            changeType: "added",
            category: "routing",
            primitiveType: "VIA",
            summary: "新增过孔 [GND]",
          },
        ],
      },
    });
    expect(diff.fileDiff!.kind).toBe("eda-semantic");
    expect(diff.fileDiff!.changes[0]!.summary).toBe("新增过孔 [GND]");
    expect(normalizeMergeFileDiff(null).fileDiff).toBeNull();

    const applied = normalizeMergeApply({
      ok: true,
      applied: ["pcb/New.epcb2"],
      commitHash: "abc1234def",
      committed: true,
      gate: "structural",
      gateNote: "未连接 EDA CLI，跳过 format validate",
      indexUpdated: true,
      droppedEntries: 0,
      syncWarning: "已写入磁盘，但客户端热同步失败",
      session: { id: "ms-1", status: "merged" },
    });
    expect(applied.commitHash).toBe("abc1234def");
    expect(applied.gate).toBe("structural");
    expect(applied.indexUpdated).toBe(true);
    expect(applied.syncWarning).toContain("热同步");
    expect(applied.session!.status).toBe("merged");
  });

  test("every label has copy in both locales", () => {
    const keys = [
      ...Object.values(MERGE_FILE_STATUS_LABEL_KEY),
      ...Object.values(MERGE_SESSION_STATUS_LABEL_KEY),
      "eda.merge.choice.local",
      "eda.merge.choice.incoming",
      "eda.merge.apply",
      "eda.merge.abort",
      "mig.conflict.merge",
    ] as const;
    for (const key of keys) {
      expect(Object.hasOwn(MESSAGES["zh-CN"], key)).toBe(true);
      expect(Object.hasOwn(MESSAGES.en, key)).toBe(true);
    }
  });
});

/* ── happy-dom harness ─────────────────────────────────────────────── */

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLInputElement",
  "HTMLIFrameElement",
  "Element",
  "Node",
  "Text",
  "Comment",
  "DocumentFragment",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];

function clearDomGlobals(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of DOM_GLOBALS) delete g[k];
  delete g.fetch;
}

interface FetchCall {
  url: string;
  method: string;
  body?: string;
}

const calls: FetchCall[] = [];
let activeWin: Window | null = null;

const SESSION = {
  id: "ms-1",
  itemId: "item-1",
  name: "Board",
  source: "Board.epro2",
  localDir: "/local/board.eprj3",
  incomingDir: "/staging/merge/ms-1/incoming/board.eprj3",
  createdAt: "2026-01-01T00:00:00.000Z",
  status: "ready",
};

const COMPARISON = {
  ok: true,
  sessionId: "ms-1",
  name: "Board",
  status: "ready",
  localDir: SESSION.localDir,
  incomingDir: SESSION.incomingDir,
  files: FILES,
  counts: { changed: 1, onlyLocal: 1, onlyIncoming: 1, identical: 1 },
  total: 4,
  truncated: false,
};

const FILE_DIFF = {
  ok: true,
  relPath: "pcb/Board.epcb2",
  status: "changed",
  noiseOnly: false,
  localExists: true,
  incomingExists: true,
  diff: {
    relPath: "pcb/Board.epcb2",
    kind: "eda-semantic",
    summary: {
      added: 1,
      removed: 0,
      moved: 0,
      modified: 0,
      unchanged: 4,
      noiseFilteredCount: 0,
      byCategory: { routing: 1 },
    },
    changes: [
      {
        id: "v1",
        changeType: "added",
        category: "routing",
        primitiveType: "VIA",
        designator: null,
        net: "GND",
        layer: "1",
        summary: "新增过孔 [GND]",
        delta: null,
      },
    ],
  },
};

const APPLY_OK = {
  ok: true,
  applied: ["pcb/Board.epcb2", "pcb/New.epcb2"],
  commitHash: "abc1234def",
  committed: true,
  gate: "structural",
  gateNote: "未连接 EDA CLI，跳过 format validate",
  indexUpdated: true,
  droppedEntries: 0,
  session: { ...SESSION, status: "merged", commitHash: "abc1234def" },
};

const MIGRATION_STATE = {
  ok: true,
  daemonOnline: true,
  stagingDir: "/staging",
  targetDefaultDir: "/projects",
  manifest: [
    {
      id: "item-1",
      name: "Board",
      sourceType: "online-export",
      fileSize: 12,
      hasLegacyAgentDir: false,
      exportedAt: "2026-01-01T00:00:00.000Z",
      status: "skipped",
      lastError: "已生成合并会话 ms-1",
    },
  ],
  mergeSessions: [SESSION],
  activeJob: null,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installDom(opts: { failFiles?: boolean } = {}): Window {
  const win = new Window({ width: 1440, height: 900, url: "http://localhost:3000/" });
  const g = globalThis as unknown as Record<string, unknown>;
  const w = win as unknown as Record<string, unknown>;
  g.window = win;
  for (const k of DOM_GLOBALS) {
    if (k === "window") continue;
    g[k] = w[k];
  }
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const { pathname, searchParams } = new URL(url, "http://localhost:3000");
    if (pathname === "/vendor/easyeda-viewer/index.html") {
      return new Response("<!doctype html><html><body></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (pathname === "/api/eda/migration/merge") {
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        if (body.action === "abort") return json({ ok: true, aborted: true });
        return json(APPLY_OK);
      }
      const kind = searchParams.get("kind");
      if (opts.failFiles && kind === "files") return json({ ok: false, error: "boom" }, 500);
      if (kind === "diff") return json(FILE_DIFF);
      if (kind === "file") {
        return json({
          ok: true,
          relPath: searchParams.get("relPath") ?? "",
          side: searchParams.get("side"),
          exists: true,
          content: "<epcb2/>",
          size: 8,
        });
      }
      return json(COMPARISON);
    }
    if (pathname === "/api/eda/environment") {
      return json({ ok: true, runMode: "half_offline", localEprj3Projects: [], onlineBackups: [] });
    }
    if (pathname === "/api/eda/projects") return json({ connected: true, projects: [] });
    if (pathname === "/api/eda/migration") {
      if ((init?.method ?? "GET") === "POST") {
        return json({
          ok: true,
          summary: { total: 1, succeeded: 0, skipped: 1, failed: 0 },
          results: [
            { id: "item-1", name: "Board", ok: true, status: "skipped", mergeSessionId: "ms-1" },
          ],
        });
      }
      return json(MIGRATION_STATE);
    }
    return json({ ok: true, data: {} });
  }) as unknown as typeof fetch;
  return win;
}

async function flush(ms = 25): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

interface Harness {
  doc: Document;
  unmount: () => Promise<void>;
}

async function mount(
  node: React.ReactElement,
  opts: { failFiles?: boolean } = {},
): Promise<Harness> {
  clearDomGlobals();
  calls.length = 0;
  const win = installDom(opts);
  activeWin = win;
  const doc = win.document as unknown as Document;
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const reactDom = await loadReactDom();
  let root: Root | null = null;
  await act(async () => {
    root = reactDom.createRoot(container as unknown as Element);
    root.render(node);
  });
  await flush();
  return {
    doc,
    unmount: async () => {
      await act(async () => {
        (root as Root | null)?.unmount();
      });
    },
  };
}

async function click(target: unknown): Promise<void> {
  await act(async () => {
    (target as { click: () => void }).click();
  });
  await flush();
}

afterEach(async () => {
  try {
    await activeWin?.happyDOM?.close?.();
  } catch {
    /* ignore */
  }
  activeWin = null;
  clearDomGlobals();
});

/* ── workbench ─────────────────────────────────────────────────────── */

function benchNode(): React.ReactElement {
  return createElement(EdaMergeWorkbench, {
    session: normalizeMergeSessions([SESSION])[0]!,
    onClose: () => {},
  });
}

describe("M2-B merge workbench", () => {
  test("lists four states, keeps only-local untouched and previews both sides", async () => {
    const h = await mount(benchNode());

    expect(h.doc.querySelector('[data-testid="merge-counts"]')).not.toBeNull();
    expect(
      h.doc.querySelector('[data-path="pcb/Board.epcb2"][data-status="changed"]'),
    ).not.toBeNull();
    // only-local and identical rows carry no decision at all.
    expect(h.doc.querySelector('[data-path="sch/Main/LocalOnly.esch2"] [data-choice]')).toBeNull();
    expect(h.doc.querySelector('[data-path="sch/Main/P1.esch2"] [data-choice]')).toBeNull();
    // The daemon's defaults: a changed file keeps local, a new file comes in.
    expect(
      h.doc
        .querySelector('[data-path="pcb/Board.epcb2"] [data-choice="local"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      h.doc
        .querySelector('[data-path="pcb/New.epcb2"] [data-choice="incoming"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Picking a file previews it through the merge route only, never the project one.
    await click(h.doc.querySelector('[data-path="pcb/Board.epcb2"] button'));
    expect(h.doc.body.innerHTML).toContain("新增过孔");
    expect(calls.some((c) => c.url.includes("kind=file") && c.url.includes("side=local"))).toBe(true);
    expect(calls.some((c) => c.url.includes("kind=file") && c.url.includes("side=incoming"))).toBe(
      true,
    );
    expect(calls.some((c) => c.url.includes("/api/eda/eprj3/"))).toBe(false);
    await h.unmount();
  });

  test("「确认合并」 posts the per-file choices and reports the commit and the gate", async () => {
    const h = await mount(benchNode());

    await click(h.doc.querySelector('[data-path="pcb/Board.epcb2"] [data-choice="incoming"]'));
    await click(h.doc.querySelector('[data-action="merge-apply-toggle"]'));
    expect(h.doc.body.innerHTML).toContain("将写入 2 个文件");

    await click(h.doc.querySelector('[data-action="merge-apply-confirm"]'));
    const applyCall = calls.find(
      (c) => c.method === "POST" && c.url.includes("/api/eda/migration/merge"),
    );
    expect(applyCall).toBeDefined();
    expect(JSON.parse(applyCall!.body ?? "{}")).toMatchObject({
      action: "apply",
      sessionId: "ms-1",
      choices: { "pcb/Board.epcb2": "incoming", "pcb/New.epcb2": "incoming" },
    });

    expect(h.doc.querySelector('[data-testid="merge-result"]')).not.toBeNull();
    expect(h.doc.body.innerHTML).toContain("abc1234");
    expect(h.doc.body.innerHTML).toContain("门禁：结构自检通过");
    expect(h.doc.body.innerHTML).toContain("已同步工程索引");
    await h.unmount();
  });

  test("「放弃合并」 drops the session", async () => {
    const h = await mount(benchNode());

    await click(h.doc.querySelector('[data-action="merge-abort"]'));
    const abortCall = calls.find(
      (c) => c.method === "POST" && c.url.includes("/api/eda/migration/merge"),
    );
    expect(JSON.parse(abortCall!.body ?? "{}")).toMatchObject({
      action: "abort",
      sessionId: "ms-1",
    });
    expect(h.doc.body.innerHTML).toContain("已放弃该合并会话");
    await h.unmount();
  });

  test("a stopped daemon degrades into a readable error with a retry", async () => {
    const h = await mount(benchNode(), { failFiles: true });
    expect(h.doc.body.innerHTML).toContain("boom");
    expect(h.doc.querySelector('[data-path="pcb/Board.epcb2"]')).toBeNull();
    await h.unmount();
  });
});

/* ── migration wizard ──────────────────────────────────────────────── */

describe("M2-B migration wizard", () => {
  test("offers the merge policy, imports with it and opens the workbench", async () => {
    const h = await mount(createElement(MigrationModal, { onClose: () => {} }));
    await flush(60);

    const mergePolicy = h.doc.querySelector('[data-action="mig-conflict-merge"]');
    expect(mergePolicy).not.toBeNull();
    await click(mergePolicy);

    await click(h.doc.querySelector('[data-action="mig-import"]'));
    const importCall = calls.find(
      (c) => c.method === "POST" && c.url.includes("/api/eda/migration"),
    );
    expect(importCall).toBeDefined();
    expect(JSON.parse(importCall!.body ?? "{}")).toMatchObject({
      action: "import-eprj3",
      conflictPolicy: "merge",
    });

    const sessions = h.doc.querySelector('[data-testid="mig-merge-sessions"]');
    expect(sessions).not.toBeNull();
    await click(h.doc.querySelector('[data-action="mig-open-merge"]'));
    expect(h.doc.querySelector('[data-testid="merge-workbench"]')).not.toBeNull();
    expect(h.doc.querySelector('[data-testid="merge-counts"]')).not.toBeNull();
    await h.unmount();
  });
});
