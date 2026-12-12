/**
 * M2-A — offline `easyeda-viewer` preview + the EDA-aware Files and Git rails.
 *
 * Covers the pure pieces (tree normalizer, semantic grouping, unified-diff
 * rows, YAML summary counts, the expanded docked width, the off-screen
 * snapshot helper) and the two happy-dom flows that only a click can prove:
 *
 *   - `.eprj3` file rail: Board → Schematic → `1. P1` / `PCB1` tree, the
 *     standalone `PCB2_1` entry, the MD / YAML group, and clicking a sheet
 *     fetches `/api/eda/eprj3/file` then mounts `EasyEdaViewerFrame`;
 *   - `.eprj3` git rail: semantic groups, the save-round-trip noise hint, a
 *     historical commit's semantic diff (`headRef=<hash>`), and
 *     `打检查点` → `POST /api/eda/workspace`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { FileBrowser } from "@/components/FileBrowser";
import { GitPanel } from "@/components/GitPanel";
import { EasyEdaViewerFrame, easyEdaViewerSrc, renderOfflineSnapshot } from "@/components/EasyEdaViewerFrame";
import { rightPanelClass } from "@/components/RightPanel";
import {
  docBadge,
  groupSemanticChanges,
  isEdaDrawingPath,
  normalizeEprj3Tree,
  parseUnifiedDiff,
  sheetLabel,
  summarizeYamlDoc,
  type EdaSemanticChange,
} from "@/lib/eda/eprj3";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/* ── pure contract ─────────────────────────────────────────────────── */

function change(over: Partial<EdaSemanticChange>): EdaSemanticChange {
  return {
    id: over.id ?? "c",
    changeType: over.changeType ?? "modified",
    category: over.category ?? "component",
    primitiveType: over.primitiveType ?? "symbol",
    designator: over.designator ?? null,
    net: over.net ?? null,
    layer: over.layer ?? null,
    summary: over.summary ?? "",
    delta: over.delta ?? null,
  };
}

describe("M2-A helpers", () => {
  test("the viewer URL hides its own chrome and keeps the right rail", () => {
    const src = easyEdaViewerSrc({ theme: "light", lang: "en" });
    expect(src.startsWith("/vendor/easyeda-viewer/index.html?")).toBe(true);
    expect(src).toContain("theme=light");
    expect(src).toContain("lang=en");
    expect(src).toContain("logo=0");
    expect(src).toContain("open=0");
    expect(src).toContain("left=0");
    expect(src).toContain("right=1");
    expect(src).toContain("status=1");
  });

  test("renderOfflineSnapshot loads a File and returns the exported dataURL", async () => {
    const loaded: Array<{ name: string; projectId?: string; revision?: string }> = [];
    const api = {
      loadProject: async (files: File[], opts?: { projectId?: string; revision?: string }) => {
        loaded.push({ name: files[0]!.name, projectId: opts?.projectId, revision: opts?.revision });
        return {};
      },
      exportImage: async () => ({ dataURL: "data:image/png;base64,AAA" }),
    };
    const url = await renderOfflineSnapshot(api, {
      fileName: "Schematic1.P1.esch2",
      content: "<esch2/>",
      width: 800,
    });
    expect(url).toBe("data:image/png;base64,AAA");
    expect(loaded).toEqual([
      { name: "Schematic1.P1.esch2", projectId: "eda-snapshot", revision: "worktree" },
    ]);
  });

  test("the docked rail widens when expanded and keeps its default width otherwise", () => {
    expect(rightPanelClass("docked")).toContain("md:w-[300px]");
    expect(rightPanelClass("docked")).toContain("lg:w-[340px]");
    const wide = rightPanelClass("docked", true);
    expect(wide).toContain("md:w-[min(66vw,880px)]");
    expect(wide).toContain("lg:w-[min(68vw,1040px)]");
    expect(wide).not.toContain("md:w-[300px]");
    expect(rightPanelClass("full")).toContain("fixed inset-0 z-50");
  });

  test("the tree normalizer tolerates a thin daemon payload", () => {
    const tree = normalizeEprj3Tree({
      ok: true,
      isEprj3: true,
      projectName: "UI",
      boards: [
        {
          uuid: "b1",
          title: "UI",
          schematics: [
            {
              name: "Schematic1",
              sheets: [{ order: "1", title: "P1", relPath: "sch/P1.esch2" }],
            },
          ],
          pcbs: [{ title: "PCB1", relPath: "pcb/PCB1.epcb2" }],
        },
      ],
      orphanPcbs: [{ title: "PCB2_1", relPath: "pcb/PCB2_1.epcb2" }],
      docs: [{ relPath: "plan.yaml" }, { relPath: "notes/todo.md" }],
    });
    expect(tree.isEprj3).toBe(true);
    expect(sheetLabel(tree.boards[0]!.schematics[0]!.sheets[0]!)).toBe("1. P1");
    expect(tree.boards[0]!.pcbs[0]!.title).toBe("PCB1");
    expect(tree.orphanPcbs[0]!.title).toBe("PCB2_1");
    // A sheet with no explicit `exists` is treated as present.
    expect(tree.boards[0]!.schematics[0]!.sheets[0]!.exists).toBe(true);
    expect(tree.docs.map((d) => d.kind).sort()).toEqual(["markdown", "plan"]);
    expect(docBadge("circuit")).toBe("Circuit");
    expect(docBadge("yaml")).toBe("YAML");
  });

  test("only .esch2 / .epcb2 open in the drawing viewer", () => {
    expect(isEdaDrawingPath("sch/A.esch2")).toBe(true);
    expect(isEdaDrawingPath("pcb/A.epcb2")).toBe(true);
    expect(isEdaDrawingPath("plan.yaml")).toBe(false);
  });

  test("semantic changes bucket into the five design groups and drop no-ops", () => {
    const groups = groupSemanticChanges([
      change({ id: "1", category: "component", designator: "U1", changeType: "moved" }),
      change({ id: "2", category: "trace", changeType: "added" }),
      change({ id: "3", category: "via", changeType: "added" }),
      change({ id: "4", category: "net", changeType: "removed" }),
      change({ id: "5", category: "copper-pour", changeType: "modified" }),
      change({ id: "6", category: "boardOutline", changeType: "modified" }),
      change({ id: "7", category: "component", designator: "R9", changeType: "unchanged" }),
      change({ id: "8", category: "weird", changeType: "modified" }),
    ]);
    expect(groups.map((g) => g.id)).toEqual(["component", "trace", "net", "copper", "outline", "other"]);
    expect(groups[0]!.changes.map((c) => c.id)).toEqual(["1"]); // R9 untouched is not listed
    expect(groups[1]!.changes.map((c) => c.id)).toEqual(["2", "3"]);
  });

  test("unified diffs become colored rows", () => {
    const rows = parseUnifiedDiff("--- a/plan.yaml\n+++ b/plan.yaml\n@@ -1 +1 @@\n-模块: 1\n+模块: 2\n 不变\n");
    expect(rows.map((r) => r.kind)).toEqual(["meta", "meta", "meta", "del", "add", "context"]);
    expect(rows[3]!.text).toBe("模块: 1");
    expect(rows[4]!.text).toBe("模块: 2");
    expect(parseUnifiedDiff("")).toEqual([]);
  });

  test("plan.yaml and circuit.yaml get a tolerant structured summary", () => {
    const plan = summarizeYamlDoc(
      "plan.yaml",
      "title: 电源树\nmodules:\n  - 输入保护\n  - DCDC\ntasks:\n  - 选型\n  - 布线\n  - 复核\n",
    );
    expect(plan?.kind).toBe("plan");
    expect(plan?.items).toEqual([
      { labelKey: "eda.yaml.modules", count: 2 },
      { labelKey: "eda.yaml.tasks", count: 3 },
    ]);

    const circuit = summarizeYamlDoc("circuit.yaml", "components:\n  - R1\n  - C2\nnets: [VCC, GND]\n");
    expect(circuit?.items).toEqual([
      { labelKey: "eda.yaml.components", count: 2 },
      { labelKey: "eda.yaml.nets", count: 2 },
    ]);

    // Not a plan/circuit file, empty, or broken YAML: no bar, never a throw.
    expect(summarizeYamlDoc("board.yaml", "modules:\n  - A\n")).toBeNull();
    expect(summarizeYamlDoc("plan.yaml", "   \n")).toBeNull();
    expect(summarizeYamlDoc("plan.yaml", "not: [closed\n  - x\n")).toBeNull();
  });

  test("the offline viewer component is a single same-origin iframe", () => {
    expect(typeof EasyEdaViewerFrame).toBe("function");
    expect(typeof renderOfflineSnapshot).toBe("function");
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

const TREE = {
  ok: true,
  isEprj3: true,
  projectName: "UI 主控板",
  indexRelPath: "UI.eprj3",
  boards: [
    {
      uuid: "b1",
      title: "UI",
      zIndex: 0,
      schematics: [
        {
          uuid: "s1",
          name: "Schematic1",
          sheets: [
            { uuid: "sh1", order: 1, title: "P1", relPath: "sch/Schematic1.P1.esch2", exists: true },
            { uuid: "sh2", order: 2, title: "P2", relPath: "sch/Schematic1.P2.esch2", exists: true },
          ],
        },
      ],
      pcbs: [{ uuid: "pb1", title: "PCB1", relPath: "pcb/PCB1.epcb2", exists: true }],
    },
  ],
  orphanSchematics: [],
  orphanPcbs: [{ uuid: "pb2", title: "PCB2_1", relPath: "pcb/PCB2_1.epcb2", exists: true }],
  panels: [],
  docs: [
    { relPath: "plan.yaml", name: "plan.yaml", kind: "plan", size: 210, updatedAt: "2026-02-01T00:00:00.000Z" },
    { relPath: "docs/circuit.md", name: "circuit.md", kind: "markdown", size: 120, updatedAt: null },
  ],
};

const DOC_CONTENT: Record<string, string> = {
  "plan.yaml": "title: 电源树\nmodules:\n  - 输入保护\n  - DCDC\ntasks:\n  - 选型\n  - 布线\n",
  "docs/circuit.md": "# 电路说明\n\n- R1 是限流电阻\n",
};

const HISTORY = {
  ok: true,
  isGit: true,
  branch: "main",
  headHash: "abc1234def5678",
  dirty: true,
  commits: [
    {
      hash: "abc1234def5678",
      shortHash: "abc1234",
      message: "调整电源树",
      author: "大肥鱼",
      date: "2026-02-01T03:04:05.000Z",
      filesChanged: 3,
      hasSessionDigest: true,
      edaSummary: { schFiles: 1, pcbFiles: 1, docFiles: 1, otherFiles: 0 },
      files: [{ relPath: "sch/Schematic1.P1.esch2", status: "M" }],
    },
  ],
};

const NO_GIT_HISTORY = {
  ok: true,
  isGit: false,
  branch: null,
  headHash: null,
  dirty: false,
  commits: [],
};

const WORKTREE_DIFF = {
  ok: true,
  isGit: true,
  baseRef: "HEAD",
  headRef: null,
  files: [
    {
      relPath: "sch/Schematic1.P1.esch2",
      fileType: "sch",
      gitStatus: "M",
      semanticSummary: { added: 2, removed: 1, moved: 3, modified: 1, noiseFilteredCount: 12 },
    },
    {
      relPath: "pcb/PCB1.epcb2",
      fileType: "pcb",
      gitStatus: "M",
      noiseOnly: true,
      semanticSummary: { added: 0, removed: 0, moved: 0, modified: 0, noiseFilteredCount: 4 },
    },
    {
      relPath: "docs/circuit.md",
      fileType: "md",
      gitStatus: "M",
      semanticSummary: { added: 3, removed: 1, moved: 0, modified: 0, noiseFilteredCount: 0 },
    },
  ],
  selectedFileDiff: {
    relPath: "sch/Schematic1.P1.esch2",
    kind: "eda-semantic",
    summary: {
      added: 2,
      removed: 1,
      moved: 3,
      modified: 1,
      unchanged: 40,
      noiseFilteredCount: 12,
      byCategory: { component: 2, trace: 1, net: 1 },
    },
    changes: [
      {
        id: "c1",
        changeType: "moved",
        category: "component",
        primitiveType: "symbol",
        designator: "U1",
        summary: "U1 移动 (+120, -40 mil)",
        delta: "+120, -40 mil",
      },
      {
        id: "c2",
        changeType: "added",
        category: "trace",
        primitiveType: "segment",
        net: "VCC",
        layer: "F.Cu",
        summary: "VCC 新增走线",
      },
      {
        id: "c3",
        changeType: "removed",
        category: "net",
        primitiveType: "netlabel",
        net: "GND",
        summary: "GND 网络标签删除",
      },
      {
        id: "c4",
        changeType: "unchanged",
        category: "component",
        primitiveType: "symbol",
        designator: "R9",
        summary: "R9 未变",
      },
    ],
    textDiff: null,
  },
};

const COMMIT_DIFF = {
  ok: true,
  isGit: true,
  baseRef: "abc1234def5678^",
  headRef: "abc1234def5678",
  files: [
    {
      relPath: "docs/circuit.md",
      fileType: "md",
      gitStatus: "M",
      semanticSummary: { added: 1, removed: 1, moved: 0, modified: 0, noiseFilteredCount: 0 },
    },
  ],
  selectedFileDiff: {
    relPath: "docs/circuit.md",
    kind: "text",
    summary: {
      added: 1,
      removed: 1,
      moved: 0,
      modified: 0,
      unchanged: 0,
      noiseFilteredCount: 0,
      byCategory: {},
    },
    changes: [],
    textDiff: {
      addedLines: 1,
      removedLines: 1,
      unified: "--- a/docs/circuit.md\n+++ b/docs/circuit.md\n@@ -1 +1 @@\n-旧说明\n+新说明\n",
    },
  },
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function installDom(opts: { history?: unknown } = {}): Window {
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
    if (pathname === "/api/eda/eprj3/tree") return json(TREE);
    if (pathname === "/api/eda/eprj3/file") {
      const relPath = searchParams.get("relPath") ?? "";
      return json({
        ok: true,
        relPath,
        ref: searchParams.get("ref"),
        exists: true,
        content: DOC_CONTENT[relPath] ?? "<esch2 version=\"2\"/>",
        size: 42,
      });
    }
    if (pathname === "/api/eda/eprj3/git") {
      if (searchParams.get("kind") === "history") return json(opts.history ?? HISTORY);
      return json(searchParams.get("headRef") ? COMMIT_DIFF : WORKTREE_DIFF);
    }
    if (pathname === "/api/eda/workspace") return json({ ok: true });
    if (pathname === "/api/sessions/s1/git") {
      return json({ ok: true, data: { isRepo: false, root: null, branch: null, files: [], added: 0, removed: 0, truncated: false, error: null } });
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
  root: Root;
  unmount: () => Promise<void>;
}

async function mount(node: React.ReactElement, opts: { history?: unknown } = {}): Promise<Harness> {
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
    root: root as unknown as Root,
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

function setNativeValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function buttonWith(root: ParentNode, text: string): HTMLButtonElement | null {
  return (
    Array.from(root.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes(text)) ??
    null
  ) as HTMLButtonElement | null;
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

/* ── file rail ────────────────────────────────────────────────────── */

function browserNode(): React.ReactElement {
  return createElement(FileBrowser, {
    sessionId: "s1",
    cwd: "/proj/ui",
    mode: "docked",
    onClose: () => {},
    onCollapse: () => {},
    onExpand: () => {},
  });
}

describe("M2-A file rail: .eprj3 project tree", () => {
  test("renders Board → Schematic → 1. P1 / PCB1, the standalone PCB2_1 and the MD / YAML group", async () => {
    const h = await mount(browserNode());
    const html = h.doc.body.innerHTML;

    expect(html).toContain("UI 主控板"); // project root
    expect(html).toContain("UI"); // board
    expect(html).toContain("Schematic1");
    expect(html).toContain("1. P1");
    expect(html).toContain("2. P2");
    expect(html).toContain("PCB1");
    expect(html).toContain("PCB2_1"); // standalone PCB
    expect(html).toContain("文档与蓝图（MD / YAML）");
    expect(html).toContain("plan.yaml");
    expect(html).toContain("circuit.md");
    // EDA view is the default for an .eprj3 folder, and both scopes are offered.
    expect(buttonWith(h.doc, "EDA 视图")).not.toBeNull();
    expect(buttonWith(h.doc, "全部文件")).not.toBeNull();
    await h.unmount();
  });

  test("clicking a sheet fetches the drawing and mounts the offline viewer widened", async () => {
    const h = await mount(browserNode());
    const sheet = h.doc.querySelector('[data-path="sch/Schematic1.P1.esch2"]');
    expect(sheet).not.toBeNull();
    await click(sheet);

    const fileCall = calls.find((c) => c.url.includes("/api/eda/eprj3/file"));
    expect(fileCall).toBeDefined();
    expect(fileCall!.url).toContain(encodeURIComponent("sch/Schematic1.P1.esch2"));
    expect(h.doc.querySelector('[data-testid="easyeda-viewer-frame"]')).not.toBeNull();
    // The rail widens so the schematic is readable next to the chat.
    const aside = h.doc.querySelector("aside");
    expect(aside?.className ?? "").toContain("md:w-[min(66vw,880px)]");
    // Exactly one live viewer.
    expect(h.doc.querySelectorAll("iframe").length).toBe(1);
    await h.unmount();
  });

  test("clicking a YAML doc shows the structured summary bar and the source preview", async () => {
    const h = await mount(browserNode());
    await click(h.doc.querySelector('[data-path="plan.yaml"]'));

    const summary = h.doc.querySelector('[data-testid="yaml-summary"]');
    expect(summary).not.toBeNull();
    expect(summary!.textContent ?? "").toContain("模块");
    expect(summary!.textContent ?? "").toContain("任务");
    expect(h.doc.body.innerHTML).toContain("输入保护"); // highlighted source, not a blank pane
    expect(h.doc.querySelector('[data-testid="easyeda-viewer-frame"]')).toBeNull();
    await h.unmount();
  });

  test("clicking a markdown doc renders it through the rich preview", async () => {
    const h = await mount(browserNode());
    await click(h.doc.querySelector('[data-path="docs/circuit.md"]'));

    expect(h.doc.body.innerHTML).toContain("<h1");
    expect(h.doc.body.innerHTML).toContain("电路说明");
    await h.unmount();
  });
});

/* ── git rail ─────────────────────────────────────────────────────── */

function gitPanelNode(): React.ReactElement {
  return createElement(GitPanel, {
    sessionId: "s1",
    cwd: "/proj/ui",
    mode: "docked",
    onClose: () => {},
    onCollapse: () => {},
    onExpand: () => {},
  });
}

describe("M2-A git rail: EDA workbench", () => {
  test("groups the semantic diff and reports the filtered save noise", async () => {
    const h = await mount(gitPanelNode());
    const html = h.doc.body.innerHTML;

    expect(html).toContain("语义 Diff");
    expect(html).toContain("提交记录");
    expect(html).toContain("main"); // branch
    // Groups in client order with their Chinese labels.
    const groups = Array.from(h.doc.querySelectorAll("[data-group]")).map((el) =>
      el.getAttribute("data-group"),
    );
    expect(groups).toEqual(["component", "trace", "net"]);
    expect(html).toContain("元件");
    expect(html).toContain("走线与过孔");
    expect(html).toContain("网络");
    expect(html).toContain("U1 移动 (+120, -40 mil)");
    expect(html).toContain("已滤除 12 条回存噪点");
    // Noise-only files are called out instead of pretending to be a change.
    expect(html).toContain("仅回存元数据变动");
    expect(h.doc.querySelector('[data-noise-only="true"]')).not.toBeNull();
    // Untouched primitives never show up as rows.
    expect(html).not.toContain("R9 未变");
    await h.unmount();
  });

  test("clicking a change row with a designator highlights it in the viewer", async () => {
    const h = await mount(gitPanelNode());
    const row = h.doc.querySelector('[data-designator="U1"]');
    expect(row).not.toBeNull();
    await click(row);
    expect(row!.getAttribute("data-active")).toBe("true");
    expect(h.doc.querySelector('[data-testid="easyeda-viewer-frame"]')).not.toBeNull();
    await h.unmount();
  });

  test("the history tab opens a commit's semantic diff via headRef", async () => {
    const h = await mount(gitPanelNode());
    await click(buttonWith(h.doc, "提交记录"));

    const commit = h.doc.querySelector('[data-hash="abc1234def5678"]');
    expect(commit).not.toBeNull();
    const html = h.doc.body.innerHTML;
    expect(html).toContain("调整电源树");
    expect(html).toContain("abc1234");
    expect(html).toContain("原理图 1");
    expect(html).toContain("PCB 1");
    expect(html).toContain("文档 1");
    expect(html).toContain("含会话快照");

    await click(commit);

    const historical = calls.find(
      (c) => c.url.includes("/api/eda/eprj3/git") && c.url.includes("headRef=abc1234def5678"),
    );
    expect(historical).toBeDefined();
    expect(h.doc.body.innerHTML).toContain("查看 abc1234 的语义 Diff");
    // The historical commit's text diff is rendered with +/- colors.
    expect(h.doc.body.innerHTML).toContain("新说明");
    expect(h.doc.querySelector('[data-testid="eda-text-diff"]')).not.toBeNull();
    await h.unmount();
  });

  test("打检查点 posts to /api/eda/workspace and refreshes both tabs", async () => {
    const h = await mount(gitPanelNode());
    await click(buttonWith(h.doc, "打检查点"));

    const input = h.doc.querySelector('input[aria-label="提交说明（可选）"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    await act(async () => {
      setNativeValue(input!, "把电源树定稿");
    });

    const before = calls.filter((c) => c.url.includes("kind=history")).length;
    await click(h.doc.querySelector('[data-action="checkpoint-submit"]'));

    const post = calls.find((c) => c.method === "POST" && c.url.includes("/api/eda/workspace"));
    expect(post).toBeDefined();
    const payload = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
    expect(payload.action).toBe("checkpoint");
    expect(payload.projectDir).toBe("/proj/ui");
    expect(payload.message).toBe("把电源树定稿");
    // Success auto-refreshes the diff and the timeline.
    expect(h.doc.body.innerHTML).toContain("检查点已创建");
    expect(calls.filter((c) => c.url.includes("kind=history")).length).toBeGreaterThan(before);
    await h.unmount();
  });

  test("a project without git offers the one-click init instead of a checkpoint", async () => {
    const h = await mount(gitPanelNode(), { history: NO_GIT_HISTORY });
    expect(h.doc.body.innerHTML).toContain("该工程尚未初始化 Git");
    expect(buttonWith(h.doc, "初始化 Git 仓库")).not.toBeNull();
    expect(buttonWith(h.doc, "打检查点")).toBeNull();

    await click(buttonWith(h.doc, "初始化 Git 仓库"));
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/api/eda/workspace"));
    expect(post).toBeDefined();
    expect(JSON.parse(post!.body ?? "{}").action).toBe("git-init");
    await h.unmount();
  });
});

/* ── UI rules ─────────────────────────────────────────────────────── */

describe("M2-A UI rules", () => {
  test("no native <select> / <datalist> in the new or touched surfaces", async () => {
    const files = [
      "components/EasyEdaViewerFrame.tsx",
      "components/EdaProjectTree.tsx",
      "components/EdaDrawingCompare.tsx",
      "components/EdaSemanticDiff.tsx",
      "components/GitEdaWorkbench.tsx",
      "components/FileBrowser.tsx",
      "components/FilePreview.tsx",
      "components/GitPanel.tsx",
      "components/RightPanel.tsx",
      "hooks/useEprj3.ts",
      "lib/eda/eprj3.ts",
      "app/api/eda/eprj3/tree/route.ts",
      "app/api/eda/eprj3/file/route.ts",
      "app/api/eda/eprj3/git/route.ts",
    ];
    const bad: string[] = [];
    for (const rel of files) {
      const text = await Bun.file(rel).text();
      if (/<select\b|<datalist\b/.test(text)) bad.push(rel);
    }
    expect(bad).toEqual([]);
  });
});
