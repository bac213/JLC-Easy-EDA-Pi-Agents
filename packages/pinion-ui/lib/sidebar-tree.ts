/**
 * Sidebar tree rules — pure helpers behind the session tree.
 *
 * The EDA workspace lists every project the user owns (often dozens), most of
 * them without a single session, and the tree started fully collapsed: the
 * active sub-session was not rendered anywhere, and a parent row gave no hint
 * of the sub-sessions hanging under it. These helpers decide what is shown,
 * in which order, and what has to be expanded to reach the active session.
 */
import {
  inferSessionDomain,
  type DesignDomain,
  type ProjectInfo,
  type SessionListItem,
} from "@/lib/control/types";

export const SIDEBAR_PREFS_KEY = "pinion.sidebar.v1";
export const UNTITLED_SESSION_NAME = "New session";

/**
 * Half-offline `.eprj3` project as reported by `/api/eda/environment`.
 * Its folder *is* the workspace, so sessions opened there use `dirPath` as cwd.
 */
export interface Eprj3Project {
  name: string;
  dirPath: string;
  indexPath?: string | null;
  hasGit?: boolean;
  hasAgentDir?: boolean;
  updatedAt?: string | null;
}

export const EPRJ3_SECTION_ID = "eprj3" as const;

export type SectionId = "eprj3" | "personal" | "my_team" | "joined" | "local";

export interface ProjectGroup {
  project: ProjectInfo;
  items: SessionListItem[];
  /** Present for half-offline `.eprj3` folders — they get their own section. */
  eprj3?: Eprj3Project;
}

export interface SessionTree {
  roots: SessionListItem[];
  childrenByParent: Map<string, SessionListItem[]>;
}

export function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function sectionIdOf(project: ProjectInfo): SectionId {
  return project.edaProjectUuid ? (project.edaTeamCategory ?? "personal") : "local";
}

/** Section of a rendered group: `.eprj3` folders never mix into "local". */
export function sectionIdOfGroup(group: ProjectGroup): SectionId {
  return group.eprj3 ? EPRJ3_SECTION_ID : sectionIdOf(group.project);
}

/**
 * The half-offline `.eprj3` group: one row per project folder, holding the
 * sessions whose cwd is that folder. `needle` keeps a project whose name,
 * path or session text matches the search box.
 */
export function eprj3Groups(
  projects: readonly Eprj3Project[],
  sessions: SessionListItem[],
  opts: { needle?: string } = {},
): ProjectGroup[] {
  const needle = (opts.needle ?? "").trim().toLowerCase();
  const groups: ProjectGroup[] = [];
  for (const eprj3 of projects) {
    const key = normPath(eprj3.dirPath);
    const items = sessions.filter((s) => normPath(s.cwd) === key);
    const hit =
      !needle ||
      `${eprj3.name} ${eprj3.dirPath}`.toLowerCase().includes(needle) ||
      items.some((s) => `${s.name} ${s.preview ?? ""}`.toLowerCase().includes(needle));
    if (!hit) continue;
    const stamp = eprj3.updatedAt ? Date.parse(eprj3.updatedAt) : Number.NaN;
    groups.push({
      project: {
        path: eprj3.dirPath.replace(/\\/g, "/"),
        name: eprj3.name,
        pinned: false,
        missing: false,
        sessionCount: items.length,
        updatedAt: Number.isNaN(stamp) ? 0 : stamp,
      },
      items,
      eprj3,
    });
  }
  return groups;
}

/** Folders already shown as `.eprj3` groups, so "local projects" keeps them out. */
export function eprj3Paths(groups: readonly ProjectGroup[]): Set<string> {
  return new Set(groups.map((g) => normPath(g.project.path)));
}

/** Roots and children of one project's sessions; a child whose parent lives
 *  elsewhere stays a root so it never disappears. */
export function buildSessionTree(items: SessionListItem[]): SessionTree {
  const ids = new Set(items.map((s) => s.id));
  const childrenByParent = new Map<string, SessionListItem[]>();
  const roots: SessionListItem[] = [];
  for (const item of items) {
    const parentId = item.parentSessionId;
    if (parentId && ids.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(item);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(item);
    }
  }
  return { roots, childrenByParent };
}

export interface SessionTitle {
  title: string | null;
  /** True when the name is the untouched default and the preview stands in. */
  fromPreview: boolean;
}

/** Untitled sessions all read "New session"; show what they actually said. */
export function sessionTitle(s: SessionListItem): SessionTitle {
  const name = (s.name ?? "").trim();
  const untitled = !name || name.toLowerCase() === UNTITLED_SESSION_NAME.toLowerCase();
  if (!untitled) return { title: name, fromPreview: false };
  const preview = (s.preview ?? "").trim();
  return { title: preview || null, fromPreview: true };
}

const ROLE_ORDER = [
  "orchestrator",
  "selection",
  "script",
  "audit",
  "pcb_handoff",
  "pcb_floorplan",
  "pcb_layout",
  "pcb_review",
  "pcb_silkscreen",
  "pcb_orchestrator",
  "pcb_route",
  "general",
];

export interface DomainBuckets {
  sch: SessionListItem[];
  pcb: SessionListItem[];
}

/** Stable key for a project's SCH / PCB sub-folder inside SidebarPrefs. */
export function domainKey(projectPath: string, domain: DesignDomain): string {
  return `${normPath(projectPath)}::${domain}`;
}

/**
 * Partition one project's sessions into SCH and PCB buckets while keeping
 * every sub-session together with its root ancestor (never splits a tree
 * across domains). Legacy rows without `designDomain` land in `sch`.
 */
export function splitProjectDomains(items: SessionListItem[]): DomainBuckets {
  const byId = new Map(items.map((s) => [s.id, s]));
  const memo = new Map<string, DesignDomain>();
  const resolve = (item: SessionListItem, seen: Set<string>): DesignDomain => {
    const cached = memo.get(item.id);
    if (cached) return cached;
    let domain: DesignDomain;
    if (item.parentSessionId && byId.has(item.parentSessionId) && !seen.has(item.parentSessionId)) {
      seen.add(item.id);
      domain = resolve(byId.get(item.parentSessionId)!, seen);
    } else {
      domain = inferSessionDomain(item);
    }
    memo.set(item.id, domain);
    return domain;
  };
  const sch: SessionListItem[] = [];
  const pcb: SessionListItem[] = [];
  for (const item of items) {
    const bucket = resolve(item, new Set()) === "pcb" ? pcb : sch;
    bucket.push(item);
  }
  return { sch, pcb };
}

/** Domain holding the active session (walks to its root so sub-sessions match their group). */
export function revealDomain(
  sessions: SessionListItem[],
  activeId: string | null,
): DesignDomain | null {
  if (!activeId) return null;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  let cursor = byId.get(activeId);
  if (!cursor) return null;
  const seen = new Set<string>([cursor.id]);
  while (cursor.parentSessionId && byId.has(cursor.parentSessionId) && !seen.has(cursor.parentSessionId)) {
    seen.add(cursor.parentSessionId);
    cursor = byId.get(cursor.parentSessionId)!;
  }
  return inferSessionDomain(cursor);
}

export interface RoleCount {
  role: string;
  count: number;
}

/** Role mix of a parent's sub-sessions, so a folded row still says what is under it. */
export function childRoleCounts(children: SessionListItem[]): RoleCount[] {
  const counts = new Map<string, number>();
  for (const child of children) {
    const role = child.agentRole || "general";
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => {
      const ia = ROLE_ORDER.indexOf(a[0]);
      const ib = ROLE_ORDER.indexOf(b[0]);
      return (ia === -1 ? ROLE_ORDER.length : ia) - (ib === -1 ? ROLE_ORDER.length : ib);
    })
    .map(([role, count]) => ({ role, count }));
}

function latest(group: ProjectGroup): number {
  return group.items.reduce((max, s) => Math.max(max, s.updatedAt), 0);
}

function emptyRank(group: ProjectGroup): number {
  if (group.project.isEdaCurrent) return 0;
  if (group.project.pinned) return 1;
  return 2;
}

/** Projects with sessions first (most recent on top), then the open EDA
 *  project, pinned folders, and the rest by name. */
export function sortProjectGroups(groups: ProjectGroup[]): ProjectGroup[] {
  const withSessions = groups.filter((g) => g.items.length > 0);
  const empty = groups.filter((g) => g.items.length === 0);
  withSessions.sort((a, b) => latest(b) - latest(a));
  empty.sort((a, b) => {
    const rank = emptyRank(a) - emptyRank(b);
    if (rank !== 0) return rank;
    return a.project.name.localeCompare(b.project.name, undefined, { numeric: true, sensitivity: "base" });
  });
  return [...withSessions, ...empty];
}

export interface EmptySplit {
  visible: ProjectGroup[];
  hidden: ProjectGroup[];
}

/** Empty projects are noise, except the one open in EasyEDA and pinned
 *  folders — those are where a new session is most likely to start. */
export function splitEmptyGroups(
  groups: ProjectGroup[],
  opts: { searching: boolean; showEmpty: boolean },
): EmptySplit {
  const visible: ProjectGroup[] = [];
  const hidden: ProjectGroup[] = [];
  for (const group of groups) {
    const keep =
      group.items.length > 0 ||
      Boolean(group.project.isEdaCurrent) ||
      group.project.pinned ||
      opts.searching ||
      opts.showEmpty;
    (keep ? visible : hidden).push(group);
  }
  return { visible, hidden };
}

export interface RevealTarget {
  /** `project.path` of the group holding the active session, if any. */
  projectPath: string | null;
  /** Ancestors that must be unfolded for the active row to render. */
  parentIds: string[];
}

export function revealTarget(
  groups: ProjectGroup[],
  sessions: SessionListItem[],
  activeId: string | null,
): RevealTarget {
  if (!activeId) return { projectPath: null, parentIds: [] };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const active = byId.get(activeId);
  if (!active) return { projectPath: null, parentIds: [] };
  const parentIds: string[] = [];
  const seen = new Set<string>([active.id]);
  let cursor = active.parentSessionId ?? null;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    parentIds.push(cursor);
    cursor = byId.get(cursor)?.parentSessionId ?? null;
  }
  const key = normPath(active.cwd);
  const group = groups.find((g) => normPath(g.project.path) === key);
  return { projectPath: group?.project.path ?? null, parentIds };
}

export interface SidebarPrefs {
  /** Sections and projects the user explicitly opened. */
  sections: string[];
  paths: string[];
  /** Sections and projects the user explicitly folded — these win over the
   *  defaults (the section holding the active session starts open). */
  collapsedSections: string[];
  collapsedPaths: string[];
  collapsedParents: string[];
  showEmpty: string[];
  /** Optional per-project domain (`path::sch` / `path::pcb`) fold overrides. */
  collapsedDomains?: string[];
  expandedDomains?: string[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const MAX_ENTRIES = 500;
const MAX_ENTRY_LENGTH = 512;

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ENTRY_LENGTH)
    .slice(0, MAX_ENTRIES);
}

export function emptySidebarPrefs(): SidebarPrefs {
  return {
    sections: [],
    paths: [],
    collapsedSections: [],
    collapsedPaths: [],
    collapsedParents: [],
    showEmpty: [],
  };
}

/** Read the saved expand state; anything unreadable falls back to empty. */
export function readSidebarPrefs(storage: StorageLike | null | undefined): SidebarPrefs {
  if (!storage) return emptySidebarPrefs();
  try {
    const raw = storage.getItem(SIDEBAR_PREFS_KEY);
    if (!raw) return emptySidebarPrefs();
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return emptySidebarPrefs();
    const collapsedDomains = stringList(parsed.collapsedDomains);
    const expandedDomains = stringList(parsed.expandedDomains);
    return {
      sections: stringList(parsed.sections),
      paths: stringList(parsed.paths),
      collapsedSections: stringList(parsed.collapsedSections),
      collapsedPaths: stringList(parsed.collapsedPaths),
      collapsedParents: stringList(parsed.collapsedParents),
      showEmpty: stringList(parsed.showEmpty),
      ...(collapsedDomains.length > 0 ? { collapsedDomains } : {}),
      ...(expandedDomains.length > 0 ? { expandedDomains } : {}),
    };
  } catch {
    return emptySidebarPrefs();
  }
}

export function writeSidebarPrefs(storage: StorageLike | null | undefined, prefs: SidebarPrefs): void {
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage full or blocked — the tree still works, it just forgets */
  }
}
