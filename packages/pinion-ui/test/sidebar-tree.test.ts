/**
 * Sidebar tree rules: nesting, titles, ordering, empty-project hiding,
 * reveal target and saved expand state.
 */
import { describe, expect, test } from "bun:test";
import {
  SIDEBAR_PREFS_KEY,
  buildSessionTree,
  childRoleCounts,
  domainKey,
  emptySidebarPrefs,
  readSidebarPrefs,
  revealDomain,
  revealTarget,
  sessionTitle,
  sortProjectGroups,
  splitEmptyGroups,
  splitProjectDomains,
  writeSidebarPrefs,
  type ProjectGroup,
} from "@/lib/sidebar-tree";
import type { ProjectInfo, SessionListItem } from "@/lib/control/types";

function session(over: Partial<SessionListItem> & { id: string }): SessionListItem {
  return {
    name: "New session",
    cwd: "/work/a",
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
  };
}

function project(over: Partial<ProjectInfo> & { path: string; name: string }): ProjectInfo {
  return { pinned: false, missing: false, sessionCount: 0, updatedAt: 0, ...over };
}

function group(p: ProjectInfo, items: SessionListItem[]): ProjectGroup {
  return { project: p, items };
}

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    map,
  };
}

describe("buildSessionTree", () => {
  test("nests children under a parent in the same project", () => {
    const parent = session({ id: "p1", agentRole: "orchestrator" });
    const child = session({ id: "c1", parentSessionId: "p1", agentRole: "script" });
    const tree = buildSessionTree([parent, child]);
    expect(tree.roots.map((s) => s.id)).toEqual(["p1"]);
    expect(tree.childrenByParent.get("p1")?.map((s) => s.id)).toEqual(["c1"]);
  });

  test("a child whose parent is not listed stays a root", () => {
    const orphan = session({ id: "c1", parentSessionId: "gone" });
    const tree = buildSessionTree([orphan]);
    expect(tree.roots.map((s) => s.id)).toEqual(["c1"]);
    expect(tree.childrenByParent.size).toBe(0);
  });
});

describe("sessionTitle", () => {
  test("an untouched name falls back to the preview", () => {
    const s = session({ id: "s1", name: "New session", preview: "先做电源模块" });
    expect(sessionTitle(s)).toEqual({ title: "先做电源模块", fromPreview: true });
  });

  test("a real name wins and keeps the preview as subtitle", () => {
    const s = session({ id: "s1", name: "[选型] T1", preview: "已提交 circuit.yaml" });
    expect(sessionTitle(s)).toEqual({ title: "[选型] T1", fromPreview: false });
  });

  test("an untitled session without a preview has no title", () => {
    expect(sessionTitle(session({ id: "s1" }))).toEqual({ title: null, fromPreview: true });
  });
});

describe("childRoleCounts", () => {
  test("counts sub-sessions per role in pipeline order", () => {
    const counts = childRoleCounts([
      session({ id: "a", agentRole: "script" }),
      session({ id: "b", agentRole: "selection" }),
      session({ id: "c", agentRole: "script" }),
      session({ id: "d" }),
    ]);
    expect(counts).toEqual([
      { role: "selection", count: 1 },
      { role: "script", count: 2 },
      { role: "general", count: 1 },
    ]);
  });
});

describe("sortProjectGroups", () => {
  test("projects with sessions come first, most recent on top", () => {
    const old = group(project({ path: "/a", name: "A" }), [session({ id: "s1", updatedAt: 10 })]);
    const fresh = group(project({ path: "/b", name: "B" }), [session({ id: "s2", updatedAt: 99 })]);
    const empty = group(project({ path: "/c", name: "C" }), []);
    expect(sortProjectGroups([old, empty, fresh]).map((g) => g.project.name)).toEqual(["B", "A", "C"]);
  });

  test("among empty projects the open EDA project and pinned folders lead", () => {
    const other = group(project({ path: "/o", name: "Other" }), []);
    const pinned = group(project({ path: "/p", name: "Pinned", pinned: true }), []);
    const current = group(project({ path: "/c", name: "Current", isEdaCurrent: true }), []);
    expect(sortProjectGroups([other, pinned, current]).map((g) => g.project.name)).toEqual([
      "Current",
      "Pinned",
      "Other",
    ]);
  });
});

describe("splitEmptyGroups", () => {
  const used = group(project({ path: "/a", name: "A" }), [session({ id: "s1" })]);
  const empty = group(project({ path: "/b", name: "B" }), []);
  const current = group(project({ path: "/c", name: "C", isEdaCurrent: true }), []);
  const pinned = group(project({ path: "/d", name: "D", pinned: true }), []);

  test("hides empty projects but keeps the open one and pinned folders", () => {
    const split = splitEmptyGroups([used, empty, current, pinned], {
      searching: false,
      showEmpty: false,
    });
    expect(split.visible.map((g) => g.project.name)).toEqual(["A", "C", "D"]);
    expect(split.hidden.map((g) => g.project.name)).toEqual(["B"]);
  });

  test("searching or the toggle shows every project", () => {
    for (const opts of [
      { searching: true, showEmpty: false },
      { searching: false, showEmpty: true },
    ]) {
      const split = splitEmptyGroups([used, empty], opts);
      expect(split.hidden).toEqual([]);
    }
  });
});

describe("revealTarget", () => {
  const parent = session({ id: "p1", cwd: "/work/a" });
  const mid = session({ id: "m1", cwd: "/work/a", parentSessionId: "p1" });
  const leaf = session({ id: "l1", cwd: "/work/a", parentSessionId: "m1" });
  const groups = [group(project({ path: "/work/a", name: "A" }), [parent, mid, leaf])];

  test("finds the project and every ancestor of the active session", () => {
    expect(revealTarget(groups, [parent, mid, leaf], "l1")).toEqual({
      projectPath: "/work/a",
      parentIds: ["m1", "p1"],
    });
  });

  test("matches the project path case- and separator-insensitively", () => {
    const g = [group(project({ path: "E:\\Work\\A", name: "A" }), [parent])];
    const s = [session({ id: "p1", cwd: "E:/work/a" })];
    expect(revealTarget(g, s, "p1").projectPath).toBe("E:\\Work\\A");
  });

  test("no active session or an unknown one reveals nothing", () => {
    expect(revealTarget(groups, [parent], null)).toEqual({ projectPath: null, parentIds: [] });
    expect(revealTarget(groups, [parent], "nope")).toEqual({ projectPath: null, parentIds: [] });
  });
});

describe("sidebar prefs", () => {
  test("round-trips through a Storage-like object", () => {
    const storage = fakeStorage();
    const prefs = {
      sections: ["personal"],
      paths: ["/work/a"],
      collapsedSections: ["joined"],
      collapsedPaths: ["/work/b"],
      collapsedParents: ["p1"],
      showEmpty: ["local"],
    };
    writeSidebarPrefs(storage, prefs);
    expect(readSidebarPrefs(storage)).toEqual(prefs);
  });

  test("broken or foreign data falls back to empty", () => {
    expect(readSidebarPrefs(fakeStorage({ [SIDEBAR_PREFS_KEY]: "{not json" }))).toEqual(emptySidebarPrefs());
    expect(
      readSidebarPrefs(fakeStorage({ [SIDEBAR_PREFS_KEY]: '{"sections":"personal","paths":[1,2]}' })),
    ).toEqual(emptySidebarPrefs());
  });

  test("a missing or throwing storage is tolerated", () => {
    expect(readSidebarPrefs(null)).toEqual(emptySidebarPrefs());
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readSidebarPrefs(throwing)).toEqual(emptySidebarPrefs());
    expect(() => writeSidebarPrefs(throwing, emptySidebarPrefs())).not.toThrow();
  });

  test("round-trips optional domain fold preferences", () => {
    const storage = fakeStorage();
    const prefs = {
      ...emptySidebarPrefs(),
      collapsedDomains: [domainKey("/work/a", "sch")],
      expandedDomains: [domainKey("/work/a", "pcb")],
    };
    writeSidebarPrefs(storage, prefs);
    expect(readSidebarPrefs(storage)).toEqual(prefs);
  });
});

describe("SCH / PCB project domain partitioning", () => {
  test("groups legacy sessions under SCH, PCB sessions under PCB, and keeps sub-sessions with their parent", () => {
    const schRoot = session({ id: "s1", agentRole: "orchestrator" });
    const schChild = session({ id: "s2", parentSessionId: "s1", agentRole: "script" });
    const pcbRoot = session({ id: "p1", designDomain: "pcb", agentRole: "pcb_layout" });
    const pcbChild = session({ id: "p2", parentSessionId: "p1", agentRole: "general" });
    const roleOnlyPcb = session({ id: "p3", agentRole: "pcb_route" });

    const buckets = splitProjectDomains([schRoot, schChild, pcbRoot, pcbChild, roleOnlyPcb]);
    expect(buckets.sch.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(buckets.pcb.map((s) => s.id)).toEqual(["p1", "p2", "p3"]);

    expect(revealDomain([schRoot, schChild, pcbRoot, pcbChild], "s2")).toBe("sch");
    expect(revealDomain([schRoot, schChild, pcbRoot, pcbChild], "p2")).toBe("pcb");
    expect(revealDomain([schRoot], null)).toBeNull();
  });
});
