"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  ChevronDown,
  CornerDownRight,
  Cpu,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  HardDrive,
  ListTree,
  Loader2,
  MessageSquarePlus,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import { cn, timeAgo, truncate } from "@/lib/utils";
import { sidebarTranslateClass } from "@/lib/layout";
import type { MessageKey } from "@/lib/i18n";
import type { SessionProcessState } from "@/lib/control/types";
import type { ProjectInfo as ProjectListItem, SessionListItem } from "@/lib/control/types";
import {
  buildSessionTree,
  childRoleCounts,
  emptySidebarPrefs,
  eprj3Groups,
  eprj3Paths,
  normPath,
  readSidebarPrefs,
  revealTarget,
  sectionIdOfGroup,
  sessionTitle,
  sortProjectGroups,
  splitEmptyGroups,
  writeSidebarPrefs,
  EPRJ3_SECTION_ID,
  type ProjectGroup,
  type SectionId,
  type SidebarPrefs,
} from "@/lib/sidebar-tree";
import type { AttentionAlert } from "@/lib/attention";
import { hasDesktopBridge, pickDirectory } from "@/lib/eda/desktop";
import { normalizeEnvironment, type EdaEnvironmentSnapshot } from "@/lib/eda/environment";
import { AttentionStrip, AwaitingDot } from "./AttentionStrip";
import { FolderPicker } from "./FolderPicker";
import { useI18n } from "./I18nProvider";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** localStorage, or null when it is unavailable (SSR, blocked storage). */
function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Dot for a session's attached pi process. `working` pulses (same animation
 * as the streaming cursor); `idle` is a hollow ring, meaning "attached but
 * nothing running". No state ⇒ nothing rendered.
 */
function ProcessDot({ state }: { state?: SessionProcessState }) {
  const { t } = useI18n();
  if (!state) return null;
  if (state === "awaiting") return <AwaitingDot label={t("ack.dotAwaiting")} />;
  const working = state === "working";
  return (
    <span
      role="img"
      aria-label={working ? t("sidebar.dotWorking") : t("sidebar.dotIdle")}
      title={working ? t("sidebar.dotWorking") : t("sidebar.dotIdle")}
      className={cn(
        "h-1.5 w-1.5 shrink-0 rounded-full",
        working ? "streaming-dot bg-success" : "border border-line-focus",
      )}
    />
  );
}

/** Role colours come from the semantic tokens only, so every theme re-skins them. */
const ROLE_STYLES: Record<string, string> = {
  orchestrator: "border-accent/30 bg-accent/15 text-accent",
  selection: "border-warning/30 bg-warning/15 text-warning",
  script: "border-success/30 bg-success/15 text-success",
  audit: "border-info/30 bg-info/15 text-info",
};

const ROLE_LABEL_KEYS: Record<string, MessageKey> = {
  orchestrator: "sidebar.roleOrchestrator",
  selection: "sidebar.roleSelection",
  script: "sidebar.roleScript",
  audit: "sidebar.roleAudit",
  general: "sidebar.roleGeneral",
};

function roleLabel(role: string, t: Translate): string | null {
  const key = ROLE_LABEL_KEYS[role];
  return key ? t(key) : null;
}

function RoleBadge({ role }: { role?: string | null }) {
  const { t } = useI18n();
  if (!role || role === "general") return null;
  const label = roleLabel(role, t);
  const cls = ROLE_STYLES[role];
  if (!label || !cls) return null;
  return (
    <span
      className={cn(
        "shrink-0 rounded-md border px-1.5 py-px text-[9.5px] font-semibold leading-tight",
        cls,
      )}
    >
      {label}
    </span>
  );
}

function formatSidebarPreview(raw: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && /"(?:ok|mode|results|error|lcsc_id)"\s*:/.test(trimmed)) {
    const errMatch = /"error"\s*:\s*"([^"]{1,60})/.exec(trimmed);
    if (errMatch) return truncate(`错误：${errMatch[1]}`, maxLen);
    const queryMatch = /"query"\s*:\s*"([^"]{1,40})/.exec(trimmed);
    if (queryMatch) return truncate(`物料检索 · ${queryMatch[1]}`, maxLen);
    const lcscMatch = /"lcsc_id"\s*:\s*"(C\d+)"/.exec(trimmed);
    if (lcscMatch) return truncate(`器件核验 · ${lcscMatch[1]}`, maxLen);
    if (/"ok"\s*:\s*true/.test(trimmed)) return "工具执行完成";
  }
  return truncate(trimmed, maxLen);
}

/** Compact amber "needs you" counter for rows that hide blocked sessions. */
function AwaitingChip({ count }: { count: number }) {
  const { t } = useI18n();
  if (count <= 0) return null;
  return (
    <span
      title={t("ack.dotAwaiting")}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-attention/40 bg-attention/15 px-1.5 py-px text-[9.5px] font-semibold leading-tight text-attention"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-attention" />
      {count > 1 ? `${t("ack.badge")} · ${count}` : t("ack.badge")}
    </span>
  );
}

/** Role mix of a folded parent's sub-sessions, so the row still says what hangs under it. */
function RoleCountChip({ role, count }: { role: string; count: number }) {
  const { t } = useI18n();
  const label = roleLabel(role, t) ?? role;
  const cls = ROLE_STYLES[role] ?? "border-line-strong bg-raised text-fg-muted";
  return (
    <span
      className={cn(
        "shrink-0 rounded border px-1 py-px text-[9.5px] font-medium leading-tight",
        cls,
      )}
    >
      {label}
      {count > 1 ? " ×" + count : ""}
    </span>
  );
}

export function Sidebar({
  sessions,
  projects,
  activeId,
  open,
  processStates = {},
  alerts = [],
  onDismissAlert,
  edaConnected = false,
  edaWorkspaceName = null,
  edaSyncing = false,
  onSyncEda,
  onOpenSettings,
  onOpenPartsMemory,
  onOpenMigration,
  environmentToken = 0,
  onClose,
  onSelect,
  onNew,
  onNewInProject,
  onNewSubSession,
  onDelete,
  onPinProject,
  onUnpinProject,
}: {
  sessions: SessionListItem[];
  projects: ProjectListItem[];
  activeId: string | null;
  open: boolean | null;
  /** Per-session pi process state from the AppShell inventory poll. */
  processStates?: Record<string, SessionProcessState>;
  /** Sessions blocked on an ACK, shown as the pop-up strip at the top. */
  alerts?: AttentionAlert[];
  onDismissAlert?: (key: string) => void;
  edaConnected?: boolean;
  edaWorkspaceName?: string | null;
  edaSyncing?: boolean;
  onSyncEda?: () => void;
  onOpenSettings?: () => void;
  onOpenPartsMemory?: () => void;
  onOpenMigration?: () => void;
  /** Bumped by AppShell after a migration so the `.eprj3` list re-reads disks. */
  environmentToken?: number;
  onClose: () => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onNewInProject: (cwd: string) => void;
  onNewSubSession?: (parent: SessionListItem) => void;
  onDelete: (id: string) => void;
  onPinProject: (path: string) => Promise<string | null>;
  onUnpinProject: (path: string) => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const [q, setQ] = useState("");
  // Expand state is saved, so it is only read after mount: the server and the
  // first client frame must render the same tree.
  const [prefs, setPrefs] = useState<SidebarPrefs>(emptySidebarPrefs);
  const [hydrated, setHydrated] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addValue, setAddValue] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [addingBusy, setAddingBusy] = useState(false);
  const [environment, setEnvironment] = useState<EdaEnvironmentSnapshot | null>(null);

  const searching = q.trim().length > 0;
  const isAwaiting = (id: string) => processStates[id] === "awaiting";
  const awaitingIn = (items: SessionListItem[]) => items.filter((s) => isAwaiting(s.id)).length;

  useEffect(() => {
    setPrefs(readSidebarPrefs(browserStorage()));
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    writeSidebarPrefs(browserStorage(), prefs);
  }, [prefs, hydrated]);

  // Half-offline `.eprj3` projects are discovered on disk by the daemon, not by
  // the project table: the sidebar asks for that snapshot itself (a stopped
  // daemon simply yields no group) and re-asks whenever AppShell bumps the
  // token after a migration.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/eda/environment", { cache: "no-store" });
        if (!res.ok) return;
        const raw = (await res.json().catch(() => null)) as unknown;
        if (!cancelled) setEnvironment(normalizeEnvironment(raw));
      } catch {
        /* daemon offline — the EDA status row above already says so */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [environmentToken]);

  const eprj3 = useMemo<ProjectGroup[]>(
    () => eprj3Groups(environment?.localEprj3Projects ?? [], sessions, { needle: q }),
    [environment, sessions, q],
  );
  const eprj3Dirs = useMemo(() => eprj3Paths(eprj3), [eprj3]);
  const showEprj3 =
    environment !== null && (eprj3.length > 0 || environment.runMode !== "online");

  const groups = useMemo<ProjectGroup[]>(() => {
    const needle = q.trim().toLowerCase();
    const matchSession = (s: SessionListItem) =>
      !needle ||
      `${s.name} ${s.cwd} ${s.modelId ?? ""} ${s.preview ?? ""}`.toLowerCase().includes(needle);
    const byCwd = new Map<string, { rawCwd: string; items: SessionListItem[] }>();
    for (const s of sessions) {
      if (!matchSession(s)) continue;
      const key = normPath(s.cwd);
      const entry = byCwd.get(key) ?? { rawCwd: s.cwd.replace(/\\/g, "/"), items: [] };
      entry.items.push(s);
      byCwd.set(key, entry);
    }
    const seen = new Set<string>();
    const out: ProjectGroup[] = [];
    for (const p of projects) {
      const key = normPath(p.path);
      seen.add(key);
      // A pinned `.eprj3` folder is already listed in its own group above.
      if (eprj3Dirs.has(key)) continue;
      const items = byCwd.get(key)?.items ?? [];
      const projectHit =
        !!needle && `${p.name} ${p.path}`.toLowerCase().includes(needle);
      if (needle && items.length === 0 && !projectHit) continue;
      // A project-name hit shows all of its sessions, not just matching ones.
      out.push({
        project: p,
        items: projectHit
          ? sessions.filter((s) => normPath(s.cwd) === key)
          : items,
      });
    }
    // Safety net: sessions whose folder isn't in the project list (race).
    for (const [key, { rawCwd, items }] of byCwd) {
      if (seen.has(key) || items.length === 0) continue;
      const parts = rawCwd.split("/").filter(Boolean);
      out.push({
        project: {
          path: rawCwd,
          name: parts[parts.length - 1] || rawCwd,
          pinned: false,
          missing: false,
          sessionCount: items.length,
          updatedAt: Math.max(...items.map((i) => i.updatedAt)),
        },
        items,
      });
    }
    return out;
  }, [projects, sessions, q, eprj3Dirs]);

  const sections = useMemo(() => {
    const buckets: Record<SectionId, ProjectGroup[]> = {
      eprj3: [],
      personal: [],
      my_team: [],
      joined: [],
      local: [],
    };
    for (const g of groups) buckets[sectionIdOfGroup(g)].push(g);
    const defs: Array<{ id: SectionId; label: string }> = [
      { id: EPRJ3_SECTION_ID, label: t("sidebar.groupEprj3") },
      { id: "personal", label: t("sidebar.groupPersonal") },
      { id: "my_team", label: t("sidebar.groupMyTeam") },
      { id: "joined", label: t("sidebar.groupJoined") },
      { id: "local", label: t("sidebar.groupLocal") },
    ];
    return defs
      .map((d) => {
        // `.eprj3` folders are already newest-first on disk, and an empty group
        // stays visible while the client is half-offline so its shortcut shows.
        const sorted = d.id === EPRJ3_SECTION_ID ? eprj3 : sortProjectGroups(buckets[d.id]);
        const showEmpty = prefs.showEmpty.includes(d.id);
        const split = splitEmptyGroups(sorted, { searching, showEmpty });
        return {
          ...d,
          groups: split.visible,
          hiddenCount: split.hidden.length,
          showEmpty,
        };
      })
      .filter(
        (s) => s.groups.length > 0 || s.hiddenCount > 0 || (s.id === EPRJ3_SECTION_ID && showEprj3),
      );
  }, [groups, eprj3, eprj3Dirs, showEprj3, t, searching, prefs.showEmpty]);

  // Where the active session lives. Derived during render (not in an effect)
  // so the very first frame — server-rendered or not — already shows it.
  const reveal = useMemo(
    () => revealTarget([...eprj3, ...groups], sessions, activeId),
    [eprj3, groups, sessions, activeId],
  );
  const revealGroup = useMemo(() => {
    if (!reveal.projectPath) return null;
    const key = normPath(reveal.projectPath);
    return [...eprj3, ...groups].find((g) => normPath(g.project.path) === key) ?? null;
  }, [eprj3, groups, reveal.projectPath]);
  const revealSectionId = revealGroup ? sectionIdOfGroup(revealGroup) : null;
  const revealPath = revealGroup ? revealGroup.project.path : null;
  const revealParentKey = reveal.parentIds.join(",");

  // Following the active session is sticky: remember what had to open, so the
  // tree does not snap shut when the user looks at another session.
  const revealKey =
    activeId && revealPath
      ? [activeId, revealSectionId ?? "", revealPath, revealParentKey].join("|")
      : null;
  const appliedReveal = useRef<string | null>(null);
  useEffect(() => {
    if (!revealKey || appliedReveal.current === revealKey) return;
    appliedReveal.current = revealKey;
    const parentIds = revealParentKey ? revealParentKey.split(",") : [];
    setPrefs((prev) => ({
      ...prev,
      sections:
        revealSectionId && !prev.sections.includes(revealSectionId)
          ? [...prev.sections, revealSectionId]
          : prev.sections,
      paths: revealPath && !prev.paths.includes(revealPath) ? [...prev.paths, revealPath] : prev.paths,
      collapsedSections: prev.collapsedSections.filter((id) => id !== revealSectionId),
      collapsedPaths: prev.collapsedPaths.filter((path) => path !== revealPath),
      collapsedParents: prev.collapsedParents.filter((id) => !parentIds.includes(id)),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealKey]);

  const toggleSection = (id: string, expanded: boolean) =>
    setPrefs((prev) =>
      expanded
        ? {
            ...prev,
            sections: prev.sections.filter((x) => x !== id),
            collapsedSections: [...prev.collapsedSections.filter((x) => x !== id), id],
          }
        : {
            ...prev,
            collapsedSections: prev.collapsedSections.filter((x) => x !== id),
            sections: [...prev.sections.filter((x) => x !== id), id],
          },
    );

  const togglePath = (path: string, expanded: boolean) =>
    setPrefs((prev) =>
      expanded
        ? {
            ...prev,
            paths: prev.paths.filter((x) => x !== path),
            collapsedPaths: [...prev.collapsedPaths.filter((x) => x !== path), path],
          }
        : {
            ...prev,
            collapsedPaths: prev.collapsedPaths.filter((x) => x !== path),
            paths: [...prev.paths.filter((x) => x !== path), path],
          },
    );

  const toggleParent = (id: string, folded: boolean) =>
    setPrefs((prev) => ({
      ...prev,
      collapsedParents: folded
        ? prev.collapsedParents.filter((x) => x !== id)
        : [...prev.collapsedParents.filter((x) => x !== id), id],
    }));

  const toggleShowEmpty = (id: string) =>
    setPrefs((prev) => ({
      ...prev,
      showEmpty: prev.showEmpty.includes(id)
        ? prev.showEmpty.filter((x) => x !== id)
        : [...prev.showEmpty, id],
    }));

  /** An explicit fold wins over the defaults; the active session's branch opens by default. */
  const isSectionOpen = (id: string) =>
    searching ||
    (!prefs.collapsedSections.includes(id) && (prefs.sections.includes(id) || revealSectionId === id));
  const isPathOpen = (path: string) =>
    searching ||
    (!prefs.collapsedPaths.includes(path) && (prefs.paths.includes(path) || revealPath === path));
  const isParentFolded = (id: string) =>
    !searching && prefs.collapsedParents.includes(id) && !reveal.parentIds.includes(id);

  const submitAdd = async () => {
    if (!addValue.trim() || addingBusy) return;
    setAddingBusy(true);
    setAddError(null);
    const err = await onPinProject(addValue.trim());
    setAddingBusy(false);
    if (err) {
      setAddError(err);
      return;
    }
    setAddValue("");
    setAdding(false);
  };

  /**
   * Shortcut for half-offline projects: pick a `.eprj3` folder on disk and pin
   * it, so its sessions can start right there. Without the Electron bridge the
   * picker is unavailable, and the plain path input opens instead.
   */
  const openLocalEprj3 = async () => {
    if (addingBusy) return;
    const picked = await pickDirectory({ title: t("sidebar.openEprj3Dir") });
    if (!picked) {
      if (!hasDesktopBridge()) {
        setAddError(null);
        setAdding(true);
      }
      return;
    }
    setAddingBusy(true);
    const err = await onPinProject(picked);
    setAddingBusy(false);
    if (err) {
      setAddValue(picked);
      setAddError(err);
      setAdding(true);
    }
  };

  return (
    <aside
      className={cn(
        "glass-sidebar fixed inset-y-0 left-0 z-40 flex h-full w-[86vw] max-w-[320px] flex-col border-r transition-transform duration-200 ease-out md:static md:z-auto md:w-[280px] md:max-w-none md:shrink-0 lg:w-[300px]",
        sidebarTranslateClass(open),
      )}
      aria-hidden={open === false}
    >
      <div className="p-3 pb-2.5">
        <div className="flex items-center gap-2">
          <button
            onClick={onNew}
            className="btn-press flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-3 py-2 text-[13px] font-medium text-primary-fg shadow-[0_2px_10px_-2px_var(--pinion-shadow-color)] transition duration-150 hover:bg-primary-hover"
          >
            <MessageSquarePlus size={15} />
            {t("action.newSession")}
          </button>
          <button
            onClick={onClose}
            className="btn-press rounded-xl p-2 text-fg-subtle transition hover:bg-raised hover:text-fg md:hidden"
            title={t("nav.closeSidebar")}
            aria-label={t("nav.closeSidebar")}
          >
            <X size={16} />
          </button>
        </div>
        <div className="glass-subtle mt-2.5 flex items-center gap-2 rounded-xl border px-2.5 py-1.5 transition duration-150 focus-within:border-line-focus/80 focus-within:ring-2 focus-within:ring-accent/15">
          <Search size={13} className="shrink-0 text-fg-subtle" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("sidebar.searchPlaceholder")}
            className="w-full bg-transparent text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ("")}
              className="rounded-md p-0.5 text-fg-faint transition hover:bg-raised hover:text-fg"
              aria-label={t("action.close")}
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="glass-subtle mt-2 flex items-center justify-between rounded-xl border px-2.5 py-1.5 text-[11px] text-fg-muted">
          <span className="flex items-center gap-1.5 truncate">
            <span
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                edaConnected ? "streaming-dot bg-success shadow-[0_0_6px_var(--pinion-success)]" : "bg-fg-faint/60",
              )}
            />
            <span className="truncate font-medium">
              {edaConnected
                ? `${t("sidebar.edaWorkspace")}${edaWorkspaceName ? " · " + edaWorkspaceName : ""}`
                : t("sidebar.edaOffline")}
            </span>
          </span>
          {onSyncEda && (
            <button
              type="button"
              onClick={onSyncEda}
              title={t("sidebar.edaSync")}
              className="rounded-md p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
            >
              <RefreshCw size={12} className={cn(edaSyncing && "animate-spin")} />
            </button>
          )}
        </div>
      </div>

      {onDismissAlert && (
        <AttentionStrip alerts={alerts} onOpen={onSelect} onDismiss={onDismissAlert} />
      )}

      <div className="flex-1 overflow-y-auto px-2 pb-2">
        {sections.length === 0 && (
          <div className="px-3 py-8 text-center text-[12.5px] text-fg-faint">
            {sessions.length === 0 && projects.length === 0 && !adding
              ? t("sidebar.emptyProjects")
              : t("sidebar.noMatches")}
          </div>
        )}

        {sections.map((section) => {
          const sectionOpen = isSectionOpen(section.id);
          return (
            <div key={section.id} className="mb-1.5">
              <div className="flex w-full items-center gap-1 rounded-lg pr-0.5 transition hover:bg-panel/60">
                <button
                  type="button"
                  onClick={() => toggleSection(section.id, sectionOpen)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-fg-muted transition hover:text-fg"
                >
                  <ChevronDown
                    size={13}
                    className={cn("shrink-0 text-fg-subtle transition-transform", !sectionOpen && "-rotate-90")}
                  />
                  {section.id === EPRJ3_SECTION_ID && (
                    <HardDrive size={13} className="shrink-0 text-success" />
                  )}
                  {section.id === "personal" && <User size={13} className="shrink-0 text-accent" />}
                  {section.id === "my_team" && <Users size={13} className="shrink-0 text-accent" />}
                  {section.id === "joined" && <ListTree size={13} className="shrink-0 text-accent" />}
                  {section.id === "local" && <FolderGit2 size={13} className="shrink-0 text-fg-subtle" />}
                  <span className="flex-1 truncate">{section.label}</span>
                  {!sectionOpen && (
                    <AwaitingChip count={section.groups.reduce((n, g) => n + awaitingIn(g.items), 0)} />
                  )}
                  <span className="rounded-full bg-raised px-1.5 py-px font-mono text-[10px] text-fg-muted">
                    {section.groups.length}
                  </span>
                </button>
                {section.id === EPRJ3_SECTION_ID && (
                  <button
                    type="button"
                    onClick={() => void openLocalEprj3()}
                    title={t("sidebar.openEprj3Dir")}
                    aria-label={t("sidebar.openEprj3Dir")}
                    className="btn-press shrink-0 rounded-md p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
                  >
                    <FolderOpen size={12} />
                  </button>
                )}
              </div>

              {sectionOpen && (
                <div className="mt-1 pl-1">
                  {section.id === EPRJ3_SECTION_ID && section.groups.length === 0 && (
                    <button
                      type="button"
                      onClick={() => void openLocalEprj3()}
                      className="mb-1 flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-[12px] text-fg-faint transition hover:bg-panel/60 hover:text-fg-secondary"
                    >
                      <FolderOpen size={12} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{t("sidebar.eprj3Empty")}</span>
                      <span className="shrink-0 rounded bg-raised px-1.5 py-px text-[10px] text-fg-muted">
                        {t("sidebar.openEprj3Dir")}
                      </span>
                    </button>
                  )}
                  {section.groups.map(({ project, items, eprj3: halfOffline }) => {
                    const isCollapsed = !isPathOpen(project.path);
                    const hasActive = items.some((s) => s.id === activeId);
                    return (
                      <div key={project.path} className="mb-1">
                        {/* Project row (level 1) */}
                        <div
                          className={cn(
                            "group flex cursor-pointer items-start gap-1.5 rounded-xl border px-2 py-2 transition",
                            hasActive ? "border-line-strong/70 bg-panel/70" : "border-transparent hover:bg-panel/50",
                          )}
                          onClick={() => togglePath(project.path, !isCollapsed)}
                        >
                          <ChevronDown
                            size={14}
                            className={cn(
                              "mt-0.5 shrink-0 text-fg-subtle transition-transform",
                              isCollapsed && "-rotate-90",
                            )}
                          />
                          {halfOffline ? (
                            <HardDrive size={14} className="mt-0.5 shrink-0 text-success" />
                          ) : project.edaProjectUuid ? (
                            <Cpu
                              size={14}
                              className={cn("mt-0.5 shrink-0", project.isEdaCurrent ? "text-success" : "text-accent")}
                            />
                          ) : (
                            <FolderGit2
                              size={14}
                              className={cn("mt-0.5 shrink-0", project.missing ? "text-warning" : "text-fg-muted")}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-fg">{project.name}</span>
                              {isCollapsed && <AwaitingChip count={awaitingIn(items)} />}
                              {project.isEdaCurrent && (
                                <span className="shrink-0 rounded-full bg-success/15 px-1.5 py-px text-[9.5px] text-success">
                                  {t("sidebar.edaCurrent")}
                                </span>
                              )}
                              <span className="shrink-0 rounded-full bg-raised px-1.5 py-px font-mono text-[10px] text-fg-muted">
                                {project.sessionCount}
                              </span>
                              {project.missing && (
                                <span className="shrink-0 rounded-full bg-warning/10 px-1.5 py-px text-[10px] text-warning-soft">
                                  {t("sidebar.missing")}
                                </span>
                              )}
                              {halfOffline?.hasGit && (
                                <span
                                  title={t("sidebar.eprj3Git")}
                                  aria-label={t("sidebar.eprj3Git")}
                                  className="shrink-0 rounded bg-raised p-0.5 text-fg-muted"
                                >
                                  <GitBranch size={10} />
                                </span>
                              )}
                              {halfOffline?.hasAgentDir && (
                                <span
                                  title={t("sidebar.eprj3Agent")}
                                  aria-label={t("sidebar.eprj3Agent")}
                                  className="shrink-0 rounded bg-accent/15 p-0.5 text-accent"
                                >
                                  <Cpu size={10} />
                                </span>
                              )}
                            </div>
                            <div
                              className="truncate font-mono text-[10.5px] text-fg-faint"
                              title={halfOffline ? t("sidebar.eprj3Hint") : undefined}
                            >
                              {project.edaTeamName ? `${project.edaTeamName}` : project.path}
                            </div>
                          </div>
                          <div
                            className="flex shrink-0 items-center opacity-0 transition group-hover:opacity-100"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              onClick={() => onNewInProject(project.path)}
                              className="rounded-md p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
                              title={t("sidebar.newSessionIn", { name: project.name })}
                            >
                              <Plus size={13} />
                            </button>
                            {halfOffline && (
                              <button
                                onClick={() => void openLocalEprj3()}
                                title={t("sidebar.openEprj3Dir")}
                                aria-label={t("sidebar.openEprj3Dir")}
                                className="rounded-md p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
                              >
                                <FolderOpen size={13} />
                              </button>
                            )}
                            {project.pinned && (
                              <button
                                onClick={() => onUnpinProject(project.path)}
                                className="rounded-md p-1 text-fg-faint transition hover:bg-raised hover:text-fg-secondary"
                                title={t("sidebar.unpinProject")}
                              >
                                <PinOff size={13} />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Sessions (level 2: main sessions -> level 3: nested sub-sessions) */}
                        {!isCollapsed && (
                          <div className="expand-reveal ml-[17px] mt-1.5 border-l border-line/80 pl-1.5">
                            {items.length === 0 ? (
                              <button
                                onClick={() => onNewInProject(project.path)}
                                className="mt-0.5 flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-[12px] text-fg-faint transition hover:bg-panel/60 hover:text-fg-secondary"
                              >
                                <Plus size={12} />
                                {t("sidebar.newSessionHere")}
                              </button>
                            ) : (
                              (() => {
                                const { roots, childrenByParent } = buildSessionTree(items);

                                return roots.map((s) => {
                                  const active = s.id === activeId;
                                  const awaiting = isAwaiting(s.id);
                                  const children = childrenByParent.get(s.id) ?? [];
                                  const folded = isParentFolded(s.id);
                                  const childAwaiting = folded ? awaitingIn(children) : 0;
                                  const heading = sessionTitle(s);
                                  const foldLabel = folded
                                    ? t("sidebar.expandSubSessions")
                                    : t("sidebar.collapseSubSessions");
                                  return (
                                    <div key={s.id} className="mb-0.5">
                                      {/* Level 2: Main session */}
                                      <div
                                        className={cn(
                                          "group/s relative cursor-pointer rounded-xl border px-2.5 py-2 transition duration-150",
                                          active
                                            ? "glass-pill border-accent/35 bg-accent/[0.11] before:absolute before:bottom-2 before:left-0 before:top-2 before:w-[2.5px] before:rounded-full before:bg-accent before:shadow-[0_0_8px_var(--pinion-accent)]"
                                            : awaiting
                                              ? "ack-row border-attention/35 bg-attention/[0.08] hover:bg-attention/[0.13] before:absolute before:bottom-2 before:left-0 before:top-2 before:w-[2.5px] before:rounded-full before:bg-attention"
                                              : "border-transparent hover:border-line/70 hover:bg-panel/55",
                                        )}
                                        onClick={() => onSelect(s.id)}
                                      >
                                        <div className="flex items-start gap-1">
                                          {children.length > 0 && (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                toggleParent(s.id, folded);
                                              }}
                                              aria-label={foldLabel}
                                              title={foldLabel}
                                              className="mt-0.5 rounded p-0.5 text-fg-subtle hover:bg-raised hover:text-fg"
                                            >
                                              <ChevronDown
                                                size={12}
                                                className={cn("transition-transform", folded && "-rotate-90")}
                                              />
                                            </button>
                                          )}
                                          <div className="min-w-0 flex-1">
                                            <div className="flex items-center gap-1.5">
                                              <ProcessDot state={processStates[s.id]} />
                                              <RoleBadge role={s.agentRole} />
                                              <span
                                                className={cn(
                                                  "truncate text-[12.5px] font-medium",
                                                  active ? "text-fg" : "text-fg-secondary",
                                                  heading.fromPreview && "italic",
                                                )}
                                              >
                                                {heading.title ? truncate(heading.title, 56) : t("sidebar.untitled")}
                                              </span>
                                              {children.length > 0 && (
                                                <span className="shrink-0 rounded-full bg-raised px-1.5 py-px font-mono text-[9.5px] text-fg-muted">
                                                  {children.length}
                                                </span>
                                              )}
                                              {awaiting && <AwaitingChip count={1} />}
                                              {childAwaiting > 0 && <AwaitingChip count={childAwaiting} />}
                                            </div>
                                            {!heading.fromPreview && s.preview && (
                                              <div className="mt-0.5 truncate text-[11px] text-fg-subtle">
                                                {formatSidebarPreview(s.preview, 56)}
                                              </div>
                                            )}
                                            {children.length > 0 && folded && (
                                              <div className="mt-1 flex flex-wrap items-center gap-1">
                                                {childRoleCounts(children).map((rc) => (
                                                  <RoleCountChip key={rc.role} role={rc.role} count={rc.count} />
                                                ))}
                                              </div>
                                            )}
                                            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] text-fg-subtle">
                                              <span className="shrink-0 whitespace-nowrap">{timeAgo(s.updatedAt)}</span>
                                              {s.messageCount > 0 && (
                                                <span className="shrink-0 whitespace-nowrap">
                                                  · {t("sidebar.msgs", { count: s.messageCount })}
                                                </span>
                                              )}
                                              {s.modelId && (
                                                <span className="min-w-0 truncate font-mono">· {s.modelId.split("/").pop()}</span>
                                              )}
                                            </div>
                                          </div>
                                          <div
                                            className="flex shrink-0 items-center opacity-0 transition group-hover/s:opacity-100"
                                            onClick={(e) => e.stopPropagation()}
                                          >
                                            {onNewSubSession && (
                                              <button
                                                onClick={() => onNewSubSession(s)}
                                                className="rounded-md p-1 text-fg-subtle transition hover:bg-raised hover:text-fg"
                                                title={t("sidebar.newSubSession")}
                                              >
                                                <Plus size={12} />
                                              </button>
                                            )}
                                            <button
                                              onClick={() => onDelete(s.id)}
                                              className="rounded-md p-1 text-fg-faint transition hover:bg-raised hover:text-danger"
                                              title={t("sidebar.deleteSession")}
                                            >
                                              <Trash2 size={12} />
                                            </button>
                                          </div>
                                        </div>
                                      </div>

                                      {/* Level 3: Nested sub-sessions */}
                                      {children.length > 0 && !folded && (
                                        <div className="expand-reveal ml-3.5 mt-1 border-l border-line/70 pl-1.5">
                                          {children.map((sub) => {
                                            const subActive = sub.id === activeId;
                                            const subAwaiting = isAwaiting(sub.id);
                                            const subHeading = sessionTitle(sub);
                                            return (
                                              <div
                                                key={sub.id}
                                                className={cn(
                                                  "group/sub relative mb-0.5 cursor-pointer rounded-xl border px-2 py-1.5 transition duration-150",
                                                  subActive
                                                    ? "glass-pill border-accent/35 bg-accent/[0.11] before:absolute before:bottom-1.5 before:left-0 before:top-1.5 before:w-[2.5px] before:rounded-full before:bg-accent before:shadow-[0_0_8px_var(--pinion-accent)]"
                                                    : subAwaiting
                                                      ? "ack-row border-attention/35 bg-attention/[0.08] hover:bg-attention/[0.13] before:absolute before:bottom-1.5 before:left-0 before:top-1.5 before:w-[2.5px] before:rounded-full before:bg-attention"
                                                      : "border-transparent hover:border-line/70 hover:bg-panel/55",
                                                )}
                                                onClick={() => onSelect(sub.id)}
                                              >
                                                <div className="flex items-start gap-1.5">
                                                  <CornerDownRight
                                                    size={11}
                                                    className="mt-1 shrink-0 text-fg-faint"
                                                  />
                                                  <div className="min-w-0 flex-1">
                                                    <div className="flex items-center gap-1.5">
                                                      <ProcessDot state={processStates[sub.id]} />
                                                      <RoleBadge role={sub.agentRole} />
                                                      <span
                                                        className={cn(
                                                          "truncate text-[12px] font-medium",
                                                          subActive ? "text-fg" : "text-fg-secondary",
                                                          subHeading.fromPreview && "italic",
                                                        )}
                                                      >
                                                        {subHeading.title
                                                          ? truncate(subHeading.title, 48)
                                                          : t("sidebar.untitled")}
                                                      </span>
                                                      {subAwaiting && <AwaitingChip count={1} />}
                                                    </div>
                                                    {!subHeading.fromPreview && sub.preview && (
                                                      <div className="mt-0.5 truncate text-[10.5px] text-fg-subtle">
                                                        {formatSidebarPreview(sub.preview, 48)}
                                                      </div>
                                                    )}
                                                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[9.5px] text-fg-subtle">
                                                      <span className="shrink-0 whitespace-nowrap">{timeAgo(sub.updatedAt)}</span>
                                                      {sub.messageCount > 0 && (
                                                        <span className="shrink-0 whitespace-nowrap">
                                                          · {t("sidebar.msgs", { count: sub.messageCount })}
                                                        </span>
                                                      )}
                                                    </div>
                                                  </div>
                                                  <button
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      onDelete(sub.id);
                                                    }}
                                                    className="rounded-md p-1 text-fg-faint opacity-0 transition hover:bg-raised hover:text-danger group-hover/sub:opacity-100"
                                                    title={t("sidebar.deleteSession")}
                                                  >
                                                    <Trash2 size={11} />
                                                  </button>
                                                </div>
                                              </div>
                                            );
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  );
                                });
                              })()
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {!searching && (section.hiddenCount > 0 || section.showEmpty) && (
                    <button
                      type="button"
                      onClick={() => toggleShowEmpty(section.id)}
                      className="mb-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-fg-faint transition hover:bg-panel/60 hover:text-fg-secondary"
                    >
                      {section.showEmpty
                        ? t("sidebar.hideEmptyProjects")
                        : t("sidebar.showEmptyProjects", { count: section.hiddenCount })}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Add project */}
        <div className="mt-1 px-0.5">
          {adding ? (
            <div className="rounded-xl border border-line-strong/70 bg-panel/60 p-2.5">
              <FolderPicker
                value={addValue}
                onChange={(path) => {
                  setAddValue(path);
                  setAddError(null);
                }}
                onSubmit={() => void submitAdd()}
                onEscape={() => {
                  setAdding(false);
                  setAddError(null);
                }}
                placeholder={t("sidebar.pathPlaceholder")}
                autoFocus
              />
              {addError && <p className="mt-1.5 text-[11.5px] text-danger-soft">{addError}</p>}
              <div className="mt-2 flex gap-1.5">
                <button
                  onClick={() => void submitAdd()}
                  disabled={addingBusy}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-2 py-1.5 text-[12px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
                >
                  {addingBusy && <Loader2 size={12} className="animate-spin" />}
                  {t("sidebar.addProject")}
                </button>
                <button
                  onClick={() => {
                    setAdding(false);
                    setAddError(null);
                  }}
                  className="rounded-lg border border-line-strong px-2.5 py-1.5 text-[12px] text-fg-muted hover:bg-raised"
                >
                  {t("action.cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setAdding(true)}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line px-3 py-2 text-[12px] text-fg-subtle transition hover:border-line-strong hover:text-fg-secondary"
            >
              <FolderPlus size={13} />
              {t("sidebar.addProjectFolder")}
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-line/60 px-3 py-2 text-[11px] text-fg-faint">
        {onOpenSettings ? (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onOpenSettings}
              className="btn-press flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-fg-secondary transition hover:bg-raised/70 hover:text-fg"
            >
              <Settings size={14} />
              <span>{t("nav.settings")}</span>
            </button>
            {onOpenPartsMemory && (
              <button
                type="button"
                onClick={onOpenPartsMemory}
                title={isZh ? "常用物料库" : "Parts library"}
                className="btn-press flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-fg-secondary transition hover:bg-raised/70 hover:text-fg"
              >
                <Cpu size={14} />
                <span>{isZh ? "物料库" : "Parts"}</span>
              </button>
            )}
            {onOpenMigration && (
              <button
                type="button"
                onClick={onOpenMigration}
                title={t("mig.title")}
                className="btn-press flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-fg-secondary transition hover:bg-raised/70 hover:text-fg"
              >
                <ArrowRightLeft size={14} />
                <span>{t("nav.migration")}</span>
              </button>
            )}
          </div>
        ) : (
          <span>
            {t("sidebar.footer")} <span className="font-mono">pi --mode rpc</span>
          </span>
        )}
        <span className="truncate font-mono text-[10px] text-fg-faint">pi --mode rpc</span>
      </div>
    </aside>
  );
}
