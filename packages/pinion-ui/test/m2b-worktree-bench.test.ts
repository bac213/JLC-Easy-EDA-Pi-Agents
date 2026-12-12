/**
 * M2-B — Worktree 选优台 (UI).
 *
 * Covers the pure contract (list / score / merge normalizers, metric copy in
 * both locales) and the happy-dom flow only a click can prove: a candidate
 * with its score card, the DRC-unavailable hint, and 「选优合并」 posting
 * `action: "merge"` to `/api/eda/worktrees`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { WorktreeBench } from "@/components/WorktreeBench";
import {
  WORKTREE_METRICS,
  emptyWorktreeList,
  normalizeWorktreeList,
  normalizeWorktreeMerge,
  normalizeWorktreeScore,
} from "@/lib/eda/worktree";
import { MESSAGES } from "@/lib/i18n";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/* ── pure contract ─────────────────────────────────────────────────── */

describe("M2-B worktree contract", () => {
  test("the list normalizer tolerates thin and offline payloads", () => {
    expect(normalizeWorktreeList(null)).toEqual(emptyWorktreeList(null));
    const offline = normalizeWorktreeList({
      ok: false,
      daemonOnline: false,
      error: "daemon offline",
    });
    expect(offline.isGit).toBe(false);
    expect(offline.worktrees).toEqual([]);
    expect(offline.error).toBe("daemon offline");

    const list = normalizeWorktreeList({
      ok: true,
      isGit: true,
      root: "/wt",
      baseBranch: "main",
      worktrees: [
        {
          name: "cand-a",
          path: "/wt/cand-a",
          branch: "wt/cand-a",
          headHash: "abc1234",
          shortHash: "abc1234",
          dirty: true,
          ahead: 2,
          behind: 1,
        },
      ],
    });
    expect(list.worktrees[0]).toMatchObject({
      name: "cand-a",
      dirty: true,
      ahead: 2,
      behind: 1,
      detached: false,
      locked: false,
      prunable: false,
    });
    // A nameless row still renders instead of throwing mid-render.
    expect(normalizeWorktreeList({ worktrees: [{}] }).worktrees[0]!.name).toBe("worktree:0");
  });

  test("the score card keeps an unknown metric unknown instead of zero", () => {
    const score = normalizeWorktreeScore({
      ok: true,
      name: "cand-a",
      baseBranch: "main",
      worktree: { components: 12, nets: 8, traces: 30, vias: 4, pads: 40, copper: 2, boardOutlines: 1, ratsnest: null },
      base: { components: 10, nets: 8, traces: 25, vias: 2, pads: 40, copper: 2, boardOutlines: 1, ratsnest: null },
      delta: { vias: 2, ratsnest: null },
      diff: {
        changedFiles: [
          {
            relPath: "pcb/PCB1.epcb2",
            fileType: "pcb",
            gitStatus: "M",
            semanticSummary: { added: 2, removed: 0, moved: 0, modified: 0, noiseFilteredCount: 0 },
          },
        ],
        added: 2,
        removed: 0,
        moved: 0,
        modified: 0,
      },
      drawings: { worktree: 2, base: 2 },
      drc: { available: false, reason: "未接入无头 DRC" },
    });
    expect(score.worktree.ratsnest).toBeNull();
    expect(score.delta.ratsnest).toBeNull();
    expect(score.delta.vias).toBe(2);
    expect(score.drc.available).toBe(false);
    expect(score.diff.changedFiles[0]!.semanticSummary!.added).toBe(2);
    expect(normalizeWorktreeScore(undefined).worktree.components).toBe(0);
  });

  test("merge results expose conflicts, the commit and a sync warning", () => {
    const conflict = normalizeWorktreeMerge({
      ok: true,
      merged: false,
      name: "cand-a",
      branch: "wt/cand-a",
      baseBranch: "main",
      conflicts: ["pcb/PCB1.epcb2"],
      message: "合并冲突，已回滚主分支（1 个文件）",
    });
    expect(conflict.merged).toBe(false);
    expect(conflict.conflicts).toEqual(["pcb/PCB1.epcb2"]);

    const merged = normalizeWorktreeMerge({
      ok: true,
      merged: true,
      name: "cand-a",
      mergeCommit: "abc1234def",
      shortHash: "abc1234",
      summary: { added: 3 },
      syncWarning: "已写入磁盘，但客户端热同步失败",
    });
    expect(merged.merged).toBe(true);
    expect(merged.shortHash).toBe("abc1234");
    expect(merged.summary.added).toBe(3);
    expect(merged.syncWarning).toContain("热同步");
  });

  test("every metric row has copy in both locales", () => {
    for (const metric of WORKTREE_METRICS) {
      expect(Object.hasOwn(MESSAGES["zh-CN"], metric.labelKey)).toBe(true);
      expect(Object.hasOwn(MESSAGES.en, metric.labelKey)).toBe(true);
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

const CANDIDATE = {
  name: "cand-a",
  path: "/wt/cand-a",
  branch: "wt/cand-a",
  headHash: "abc1234def",
  shortHash: "abc1234",
  detached: false,
  dirty: false,
  locked: false,
  prunable: false,
  ahead: 1,
  behind: 0,
  createdAt: null,
};

const LIST = { ok: true, isGit: true, root: "/wt", baseBranch: "main", worktrees: [CANDIDATE] };

const METRICS = (vias: number) => ({
  components: 12,
  nets: 8,
  traces: 30,
  vias,
  pads: 40,
  copper: 2,
  boardOutlines: 1,
  ratsnest: null,
  boardSize: null,
});

const SCORE = {
  ok: true,
  name: "cand-a",
  path: "/wt/cand-a",
  branch: "wt/cand-a",
  baseBranch: "main",
  worktree: METRICS(4),
  base: METRICS(2),
  delta: { vias: 2, traces: 0, ratsnest: null },
  diff: {
    changedFiles: [
      {
        relPath: "pcb/PCB1.epcb2",
        fileType: "pcb",
        gitStatus: "M",
        noiseOnly: false,
        semanticSummary: { added: 2, removed: 0, moved: 0, modified: 0, noiseFilteredCount: 0 },
      },
    ],
    added: 2,
    removed: 0,
    moved: 0,
    modified: 0,
  },
  drawings: { worktree: 2, base: 2 },
  drc: { available: false, reason: "未接入无头 DRC" },
  generatedAt: null,
};

const DIFF = {
  ok: true,
  isGit: true,
  baseRef: "main",
  headRef: "WORKTREE",
  files: [
    {
      relPath: "pcb/PCB1.epcb2",
      fileType: "pcb",
      gitStatus: "M",
      noiseOnly: false,
      semanticSummary: { added: 2, removed: 0, moved: 0, modified: 0, noiseFilteredCount: 0 },
    },
  ],
  selectedFileDiff: {
    relPath: "pcb/PCB1.epcb2",
    kind: "eda-semantic",
    summary: {
      added: 2,
      removed: 0,
      moved: 0,
      modified: 0,
      unchanged: 10,
      noiseFilteredCount: 0,
      byCategory: { component: 2 },
    },
    changes: [
      {
        id: "c1",
        changeType: "added",
        category: "component",
        primitiveType: "symbol",
        designator: "U1",
        summary: "新增元件 U1",
      },
    ],
    textDiff: null,
  },
};

const MERGE_OK = {
  ok: true,
  merged: true,
  alreadyUpToDate: false,
  name: "cand-a",
  branch: "wt/cand-a",
  baseBranch: "main",
  mergeCommit: "abc1234def",
  shortHash: "abc1234",
  conflicts: [],
  summary: { added: 2, removed: 0, moved: 0, modified: 0 },
  removedWorktree: false,
  deletedBranch: false,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installDom(opts: { list?: unknown; failList?: boolean } = {}): Window {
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
    if (pathname === "/api/eda/worktrees") {
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        if (body.action === "merge") return json(MERGE_OK);
        if (body.action === "create") return json({ ok: true, created: true, worktree: { name: "cand-b" } });
        return json({ ok: true, removed: true });
      }
      const kind = searchParams.get("kind");
      if (opts.failList && kind !== "score" && kind !== "diff" && kind !== "file") {
        return json({ ok: false, error: "boom" }, 500);
      }
      if (kind === "score") return json(SCORE);
      if (kind === "diff") return json(DIFF);
      if (kind === "file") {
        return json({
          ok: true,
          relPath: searchParams.get("relPath") ?? "",
          ref: searchParams.get("ref"),
          exists: true,
          content: "<epcb2/>",
          size: 8,
        });
      }
      return json(opts.list ?? LIST);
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
  opts: { list?: unknown; failList?: boolean } = {},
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

/* ── bench ─────────────────────────────────────────────────────────── */

function benchNode(): React.ReactElement {
  return createElement(WorktreeBench, {
    projectDir: "/proj/ui",
    refreshToken: 0,
    onWiden: () => {},
  });
}

describe("M2-B worktree bench", () => {
  test("shows the candidate, its score card and the DRC-unavailable hint", async () => {
    const h = await mount(benchNode());

    expect(h.doc.querySelector('[data-worktree="cand-a"]')).not.toBeNull();
    const score = h.doc.querySelector('[data-testid="wt-score"]');
    expect(score).not.toBeNull();
    expect(h.doc.querySelector('[data-metric="vias"]')).not.toBeNull();
    expect(h.doc.body.innerHTML).toContain("DRC 不可用");
    // The changed file is clickable and the semantic diff of the candidate is shown.
    expect(h.doc.querySelector('[data-path="pcb/PCB1.epcb2"]')).not.toBeNull();
    expect(h.doc.body.innerHTML).toContain("新增元件 U1");
    // The worktree diff is fetched through the validated bench route, never the project one.
    expect(calls.some((c) => c.url.includes("/api/eda/worktrees?kind=diff"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/api/eda/eprj3/"))).toBe(false);
    await h.unmount();
  });

  test("「选优合并」 posts a merge and reports the commit", async () => {
    const h = await mount(benchNode());

    await click(h.doc.querySelector('[data-action="wt-merge-toggle"]'));
    expect(h.doc.querySelector('[data-action="wt-merge-confirm"]')).not.toBeNull();

    await click(h.doc.querySelector('[data-action="wt-merge-confirm"]'));
    const mergeCall = calls.find((c) => c.method === "POST" && c.url.includes("/api/eda/worktrees"));
    expect(mergeCall).toBeDefined();
    expect(JSON.parse(mergeCall!.body ?? "{}")).toMatchObject({
      action: "merge",
      projectDir: "/proj/ui",
      name: "cand-a",
    });
    expect(h.doc.body.innerHTML).toContain("已合并 cand-a（abc1234）");
    await h.unmount();
  });

  test("an empty root explains how to start instead of rendering a blank rail", async () => {
    const h = await mount(benchNode(), { list: { ok: true, isGit: true, root: "/wt", baseBranch: "main", worktrees: [] } });
    expect(h.doc.body.innerHTML).toContain("还没有候选 worktree");
    expect(h.doc.querySelector('[data-testid="wt-score"]')).toBeNull();
    await h.unmount();
  });

  test("a stopped daemon degrades into a readable error with a retry", async () => {
    const h = await mount(benchNode(), { failList: true });
    expect(h.doc.body.innerHTML).toContain("boom");
    expect(h.doc.querySelector('[data-worktree="cand-a"]')).toBeNull();
    await h.unmount();
  });
});
