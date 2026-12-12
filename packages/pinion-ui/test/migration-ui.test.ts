/**
 * Migration workbench (M1) — 全在线 → 半离线 `.eprj3`.
 *
 * Covers the dialog itself (run-mode badge, source tabs, the full-online gate
 * on import, the daemon calls it makes) plus the two pure pieces that keep a
 * half-offline project self-contained: `.eprj3` detection and the
 * `--session-dir` CLI flag.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { loadReactDom } from "./helpers/dom";
import { isEprj3Workspace } from "@/lib/pi/manager";
import { buildSpawnArgs } from "@/lib/pi/rpc-client";
import { eprj3Groups } from "@/lib/sidebar-tree";
import type { SessionListItem } from "@/lib/control/types";

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLButtonElement",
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

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const HALF_OFFLINE_ENV = {
  ok: true,
  daemonOnline: true,
  runMode: "half_offline",
  runModeSource: "sys_Environment",
  editorVersion: "4.1.128",
  dataDir: "C:/LCEDA-Pro",
  localEprj3Projects: [
    {
      name: "电源板",
      dirPath: "C:/proj/power",
      indexPath: "C:/proj/power/power.eprj3",
      hasGit: true,
      hasAgentDir: true,
      hasPcb: true,
      hasSch: true,
      updatedAt: "2026-01-02T03:04:05.000Z",
    },
  ],
  onlineBackups: [
    {
      name: "电源板备份",
      dirPath: "C:/backup/power",
      zipPath: "C:/backup/power/power.zip",
      updatedAt: "2026-01-02T03:04:05.000Z",
    },
  ],
};

const ONLINE_ENV = { ...HALF_OFFLINE_ENV, runMode: "online" };

const CUSTOM_DIR = "C:/backup/legacy.epro2";

const PROJECTS = {
  ok: true,
  connected: true,
  workspaceName: "我的工作区",
  currentProjectUuid: "u2",
  projects: [
    {
      uuid: "u1",
      name: "云端电源板",
      shadowPath: "C:/shadow/power",
      isCurrent: false,
      teamCategory: "personal",
      teamName: "个人",
    },
    {
      uuid: "u2",
      name: "云端主控板",
      shadowPath: "C:/shadow/main",
      isCurrent: true,
      teamCategory: "my_team",
      teamName: "我的团队",
    },
  ],
};

const MIGRATION_STATE = {
  ok: true,
  daemonOnline: true,
  stagingDir: "C:/staging",
  targetDefaultDir: "C:/work/eprj3",
  manifest: [
    {
      id: "i1",
      name: "电源板",
      sourceType: "online-backup",
      filePath: "C:/backup/power/power.zip",
      fileSize: 2048,
      hasLegacyAgentDir: true,
      exportedAt: "2026-01-02T03:04:05.000Z",
      status: "staged",
    },
  ],
};

/** The manifest flips to `imported` once the dialog posts `import-eprj3`. */
const IMPORTED_STATE = {
  ...MIGRATION_STATE,
  manifest: [
    {
      ...MIGRATION_STATE.manifest[0],
      status: "imported",
      importedAt: "2026-01-03T04:05:06.000Z",
      importedDirPath: "C:/work/eprj3/电源板",
    },
  ],
};

interface FetchCall {
  url: string;
  method: string;
  body?: string;
}

const calls: FetchCall[] = [];
let envPayload: unknown = HALF_OFFLINE_ENV;
let imported = false;
let activeWin: Window | null = null;
const originalFetch = globalThis.fetch;

function installFetch(): void {
  calls.length = 0;
  imported = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, body });

    if (url.startsWith("/api/eda/environment")) return json(envPayload);
    if (url.startsWith("/api/eda/projects")) return json(PROJECTS);
    if (url.startsWith("/api/eda/migration")) {
      if (method === "GET") return json(imported ? IMPORTED_STATE : MIGRATION_STATE);
      if (method === "POST") {
        if (body?.includes('"import-eprj3"')) imported = true;
        return json({ ok: true, summary: { total: 1, succeeded: 1, skipped: 0, failed: 0 } });
      }
      return json({ ok: true, manifest: imported ? IMPORTED_STATE.manifest : [] });
    }
    if (url.startsWith("/api/eda/workspace")) return json({ ok: true });
    return json({ ok: true });
  }) as unknown as typeof fetch;
}

interface Harness {
  win: Window;
  container: HTMLElement;
  unmount: () => Promise<void>;
}

async function mount(opts: { env?: unknown; onMigrated?: () => void } = {}): Promise<Harness> {
  clearDomGlobals();
  const win = installDom();
  activeWin = win;
  envPayload = opts.env ?? HALF_OFFLINE_ENV;
  installFetch();

  const doc = win.document as unknown as Document;
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const { MigrationModal } = await import("@/components/MigrationModal");
  const reactDom = await loadReactDom();
  let root: Root | null = null;
  await act(async () => {
    root = reactDom.createRoot(container as unknown as Element);
    root.render(
      createElement(MigrationModal, { onClose: () => {}, onMigrated: opts.onMigrated }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  return {
    win,
    container: container as unknown as HTMLElement,
    unmount: async () => {
      await act(async () => {
        root?.unmount();
      });
    },
  };
}

function buttonWith(container: HTMLElement, text: string): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes(text),
    ) ?? null
  ) as HTMLButtonElement | null;
}

function buttonWithTitle(container: HTMLElement, title: string): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll("button")).find(
      (b) => (b.getAttribute("title") ?? "") === title,
    ) ?? null
  ) as HTMLButtonElement | null;
}

function checkboxNear(container: HTMLElement, text: string): HTMLInputElement | null {
  const label = Array.from(container.querySelectorAll("label")).find((l) =>
    (l.textContent ?? "").includes(text),
  );
  return (label?.querySelector("input") ?? null) as HTMLInputElement | null;
}

async function click(el: { click: () => void }): Promise<void> {
  await act(async () => {
    el.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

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

describe("migration modal", () => {
  test("shows the live run mode and the cloud projects", async () => {
    const h = await mount();
    try {
      const text = h.container.textContent ?? "";
      expect(text).toContain("迁移到半离线 .eprj3");
      expect(text).toContain("半离线");
      expect(text).toContain("4.1.128");
      expect(text).toContain("云端电源板");
      expect(text).toContain("云端主控板");

      expect(calls.some((c) => c.url === "/api/eda/environment?refresh=1")).toBe(true);
      expect(calls.some((c) => c.url === "/api/eda/projects")).toBe(true);
      expect(calls.some((c) => c.url === "/api/eda/migration")).toBe(true);
      // The staged manifest is listed with its source, size and legacy marker.
      expect(text).toContain("本机备份");
      expect(text).toContain("2.0 KB");
      expect(text).toContain("已暂存");
    } finally {
      await h.unmount();
    }
  });

  test("switches to the local-backup tab and stages a .zip backup", async () => {
    const h = await mount();
    try {
      const tab = buttonWith(h.container, "本机备份直导");
      expect(tab).toBeTruthy();
      await click(tab!);

      const text = h.container.textContent ?? "";
      expect(text).toContain("电源板备份");
      expect(buttonWith(h.container, "加入暂存队列")).toBeTruthy();

      const box = checkboxNear(h.container, "电源板备份");
      expect(box).toBeTruthy();
      await click(box!);

      const stage = buttonWith(h.container, "加入暂存队列");
      expect(stage!.disabled).toBe(false);
      await click(stage!);

      const post = calls.find((c) => c.method === "POST" && c.url === "/api/eda/migration");
      expect(post).toBeTruthy();
      const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
      expect(body.action).toBe("stage-backups");
      expect(body.customDir).toBeUndefined();
      expect(body.items).toEqual([
        { name: "电源板备份", zipPath: "C:/backup/power/power.zip" },
      ]);
    } finally {
      await h.unmount();
    }
  });

  test("a custom .epro2 folder alone can be staged", async () => {
    const h = await mount();
    try {
      await click(buttonWith(h.container, "本机备份直导")!);
      const input = Array.from(h.container.querySelectorAll("input")).find(
        (i) => i.getAttribute("placeholder") === "输入 .epro2 备份目录的绝对路径",
      ) as HTMLInputElement | undefined;
      expect(input).toBeTruthy();

      // React tracks the node's value, so write through the native setter.
      const setValue = Object.getOwnPropertyDescriptor(
        h.win.HTMLInputElement.prototype,
        "value",
      )!.set!;
      await act(async () => {
        setValue.call(input, CUSTOM_DIR);
        input!.dispatchEvent(new h.win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const stage = buttonWith(h.container, "加入暂存队列");
      expect(stage!.disabled).toBe(false);
      await click(stage!);

      const post = calls.find(
        (c) => c.method === "POST" && (c.body ?? "").includes('"stage-backups"'),
      );
      expect(post).toBeTruthy();
      const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
      expect(body.customDir).toBe(CUSTOM_DIR);
      expect(body.items).toBeUndefined();
    } finally {
      await h.unmount();
    }
  });

  test("cloud export is blocked outside full online mode", async () => {
    const h = await mount();
    try {
      const text = h.container.textContent ?? "";
      expect(text).toContain("请先在全在线模式下导出，或切换到『本机备份直导』标签");
      const exportBtn = buttonWith(h.container, "批量导出到暂存区");
      expect(exportBtn).toBeTruthy();
      expect(exportBtn!.disabled).toBe(true);
    } finally {
      await h.unmount();
    }
  });

  test("full online mode warns about the half-offline switch and gates the import", async () => {
    const h = await mount({ env: ONLINE_ENV });
    try {
      const text = h.container.textContent ?? "";
      expect(text).toContain("全在线");
      expect(text).toContain(
        "当前客户端为全在线模式，请先在嘉立创 EDA 设置中切至『半离线模式』并重启客户端，然后点右上角刷新即可开始导入",
      );
      const importBtn = buttonWith(h.container, "批量导入为 .eprj3");
      expect(importBtn).toBeTruthy();
      expect(importBtn!.disabled).toBe(true);
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    } finally {
      await h.unmount();
    }
  });

  test("imports the staged queue with the chosen policy and reports the summary", async () => {
    let migrated = 0;
    const h = await mount({ onMigrated: () => (migrated += 1) });
    try {
      const conflict = buttonWith(h.container, "自动重命名");
      expect(conflict).toBeTruthy();
      await click(conflict!);

      const importBtn = buttonWith(h.container, "批量导入为 .eprj3");
      expect(importBtn).toBeTruthy();
      // targetDir defaults to the daemon's targetDefaultDir, so it is enabled.
      expect(importBtn!.disabled).toBe(false);
      await click(importBtn!);

      const post = calls.find(
        (c) => c.method === "POST" && (c.body ?? "").includes('"import-eprj3"'),
      );
      expect(post).toBeTruthy();
      const body = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
      expect(body).toMatchObject({
        action: "import-eprj3",
        targetFolderPath: "C:/work/eprj3",
        conflictPolicy: "rename",
        copyLegacyAgentDir: true,
        initGit: true,
      });

      const text = h.container.textContent ?? "";
      expect(text).toContain("导入完成");
      expect(text).toContain("成功 1");
      expect(migrated).toBe(1);
    } finally {
      await h.unmount();
    }
  });

  test("clearing the staging queue issues a DELETE", async () => {
    const h = await mount();
    try {
      await click(buttonWith(h.container, "清空暂存区")!);
      expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/eda/migration")).toBe(true);
    } finally {
      await h.unmount();
    }
  });

  test("the workspace actions post through the proxy", async () => {
    const h = await mount();
    try {
      await click(buttonWith(h.container, "批量导入为 .eprj3")!);
      const git = buttonWith(h.container, "初始化 Git 仓库");
      expect(git).toBeTruthy();
      await click(git!);
      const post = calls.find(
        (c) => c.method === "POST" && (c.body ?? "").includes('"git-init"'),
      );
      expect(post).toBeTruthy();
      expect(post!.url).toBe("/api/eda/workspace");
      expect(JSON.parse(post!.body ?? "{}")).toMatchObject({
        action: "git-init",
        projectDir: "C:/work/eprj3/电源板",
      });

      const checkpoint = buttonWith(h.container, "创建检查点");
      expect(checkpoint).toBeTruthy();
      await click(checkpoint!);
      expect(
        calls.some(
          (c) => c.method === "POST" && (c.body ?? "").includes('"checkpoint"'),
        ),
      ).toBe(true);
    } finally {
      await h.unmount();
    }
  });
});

describe("half-offline .eprj3 workspaces", () => {
  test("a folder holding a .eprj3 index is detected", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pinion-eprj3-"));
    try {
      expect(await isEprj3Workspace(dir)).toBe(false);
      await fs.writeFile(path.join(dir, "电源板.eprj3"), "{}");
      expect(await isEprj3Workspace(dir)).toBe(true);
      expect(await isEprj3Workspace(path.join(dir, "missing"))).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("--session-dir is passed only for a fresh project session", () => {
    const withDir = buildSpawnArgs({ cwd: "/p", sessionDir: "/p/.eda-agent/sessions" });
    expect(withDir[withDir.indexOf("--session-dir") + 1]).toBe("/p/.eda-agent/sessions");
    expect(withDir).not.toContain("--session");

    const resumed = buildSpawnArgs({
      cwd: "/p",
      sessionFile: "/p/.eda-agent/sessions/a.jsonl",
      sessionDir: "/p/.eda-agent/sessions",
    });
    expect(resumed).toContain("--session");
    expect(resumed).not.toContain("--session-dir");

    const plain = buildSpawnArgs({ cwd: "/p" });
    expect(plain).not.toContain("--session-dir");
  });

  test("the sidebar groups .eprj3 folders with their own sessions", () => {
    const session = (over: Partial<SessionListItem> & { id: string }): SessionListItem => ({
      name: "New session",
      cwd: "/p/power",
      provider: null,
      modelId: null,
      thinkingLevel: null,
      piSessionId: null,
      piSessionFile: null,
      createdAt: 0,
      updatedAt: 0,
      lastTurnMs: null,
      preview: null,
      messageCount: 0,
      ...over,
    });
    const groups = eprj3Groups(
      [
        { name: "电源板", dirPath: "C:\\p\\power", hasGit: true, hasAgentDir: true },
        { name: "主控板", dirPath: "C:\\p\\main" },
      ],
      [session({ id: "s1", cwd: "C:/p/power" }), session({ id: "s2", cwd: "C:/p/main" })],
    );
    expect(groups.map((g) => g.project.name)).toEqual(["电源板", "主控板"]);
    expect(groups[0]!.items.map((s) => s.id)).toEqual(["s1"]);
    expect(groups[0]!.eprj3?.hasGit).toBe(true);
    // The real folder is the cwd of the project, not a shadow workspace.
    expect(groups[0]!.project.path).toBe("C:/p/power");

    const filtered = eprj3Groups(
      [{ name: "电源板", dirPath: "C:/p/power" }],
      [],
      { needle: "主控" },
    );
    expect(filtered).toEqual([]);
  });
});
