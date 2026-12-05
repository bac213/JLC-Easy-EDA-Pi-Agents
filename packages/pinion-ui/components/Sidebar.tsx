"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  CornerDownRight,
  Cpu,
  FolderGit2,
  FolderPlus,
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
import type { SessionProcessState } from "@/lib/control/types";
import type { ProjectInfo as ProjectListItem, SessionListItem } from "@/lib/control/types";
import { FolderPicker } from "./FolderPicker";
import { useI18n } from "./I18nProvider";

/**
 * Dot for a session's attached pi process. `working` pulses (same animation
 * as the streaming cursor); `idle` is a hollow ring, meaning "attached but
 * nothing running". No state ⇒ nothing rendered.
 */
function ProcessDot({ state }: { state?: SessionProcessState }) {
  const { t } = useI18n();
  if (!state) return null;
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

function RoleBadge({ role }: { role?: string | null }) {
  if (!role || role === "general") return null;
  const map: Record<string, { label: string; cls: string }> = {
    orchestrator: { label: "编排", cls: "bg-indigo-500/15 text-indigo-400 border-indigo-500/30" },
    selection: { label: "选型", cls: "bg-amber-500/15 text-amber-400 border-amber-500/30" },
    script: { label: "脚本", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30" },
    audit: { label: "审计", cls: "bg-sky-500/15 text-sky-400 border-sky-500/30" },
  };
  const cfg = map[role];
  if (!cfg) return null;
  return (
    <span
      className={cn(
        "shrink-0 rounded border px-1 py-px text-[9.5px] font-medium leading-tight",
        cfg.cls,
      )}
    >
      {cfg.label}
    </span>
  );
}

export function Sidebar({
  sessions,
  projects,
  activeId,
  open,
  processStates = {},
  edaConnected = false,
  edaWorkspaceName = null,
  edaSyncing = false,
  onSyncEda,
  onOpenSettings,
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
  edaConnected?: boolean;
  edaWorkspaceName?: string | null;
  edaSyncing?: boolean;
  onSyncEda?: () => void;
  onOpenSettings?: () => void;
  onClose: () => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onNewInProject: (cwd: string) => void;
  onNewSubSession?: (parent: SessionListItem) => void;
  onDelete: (id: string) => void;
  onPinProject: (path: string) => Promise<string | null>;
  onUnpinProject: (path: string) => void;
}) {
  const { t } = useI18n();
  const [q, setQ] = useState("");
  // Default collapsed: both top-level workspace sections and individual projects start collapsed.
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set());
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);
  const [addValue, setAddValue] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [addingBusy, setAddingBusy] = useState(false);

  const toggleSection = (sectionId: string) =>
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });

  const toggle = (cwd: string) =>
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd);
      else next.add(cwd);
      return next;
    });

  const toggleParent = (sessionId: string) =>
    setCollapsedParents((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });

  // Always keep active sub-session's parent expanded.
  useEffect(() => {
    if (!activeId) return;
    const active = sessions.find((x) => x.id === activeId);
    if (active?.parentSessionId && collapsedParents.has(active.parentSessionId)) {
      setCollapsedParents((prev) => {
        const next = new Set(prev);
        next.delete(active.parentSessionId!);
        return next;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const groups = useMemo(() => {
    const normPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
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
    const out: Array<{ project: ProjectListItem; items: SessionListItem[] }> = [];
    for (const p of projects) {
      const key = normPath(p.path);
      seen.add(key);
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
  }, [projects, sessions, q]);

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

  const searching = q.trim().length > 0;

  const sections = useMemo(() => {
    type SectionId = "personal" | "my_team" | "joined" | "local";
    const buckets: Record<SectionId, Array<{ project: ProjectListItem; items: SessionListItem[] }>> = {
      personal: [],
      my_team: [],
      joined: [],
      local: [],
    };
    for (const g of groups) {
      if (g.project.edaProjectUuid) {
        const cat = g.project.edaTeamCategory ?? "personal";
        buckets[cat].push(g);
      } else {
        buckets.local.push(g);
      }
    }
    const defs: Array<{ id: SectionId; label: string }> = [
      { id: "personal", label: t("sidebar.groupPersonal") },
      { id: "my_team", label: t("sidebar.groupMyTeam") },
      { id: "joined", label: t("sidebar.groupJoined") },
      { id: "local", label: t("sidebar.groupLocal") },
    ];
    return defs
      .map((d) => ({ ...d, groups: buckets[d.id] }))
      .filter((s) => s.groups.length > 0);
  }, [groups, t]);

  return (
    <aside
      className={cn(
        "fixed inset-y-0 left-0 z-40 flex h-full w-[86vw] max-w-[320px] flex-col border-r border-line/80 bg-app transition-transform duration-200 ease-out md:static md:z-auto md:w-[280px] md:max-w-none md:shrink-0 lg:w-[300px]",
        sidebarTranslateClass(open),
      )}
      aria-hidden={open === false}
    >
      <div className="p-3">
        <div className="flex items-center gap-2">
          <button
            onClick={onNew}
            className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-3 py-2.5 text-[13.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
          >
            <MessageSquarePlus size={16} />
            {t("action.newSession")}
          </button>
          <button
            onClick={onClose}
            className="rounded-xl p-2.5 text-fg-subtle transition hover:bg-raised hover:text-fg md:hidden"
            title={t("nav.closeSidebar")}
            aria-label={t("nav.closeSidebar")}
          >
            <X size={16} />
          </button>
        </div>
        <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-panel/70 px-3 py-2">
          <Search size={13} className="shrink-0 text-fg-subtle" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("sidebar.searchPlaceholder")}
            className="w-full bg-transparent text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
          />
        </div>
        <div className="mt-2 flex items-center justify-between px-1 text-[11px] text-fg-subtle">
          <span className="flex items-center gap-1.5 truncate">
            <span
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                edaConnected ? "bg-success" : "bg-fg-faint/60",
              )}
            />
            <span className="truncate">
              {edaConnected
                ? `${t("sidebar.edaWorkspace")}${edaWorkspaceName ? ` · ${edaWorkspaceName}` : ""}`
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

      <div className="flex-1 overflow-y-auto px-2 pb-2">
        {groups.length === 0 && (
          <div className="px-3 py-8 text-center text-[12.5px] text-fg-faint">
            {sessions.length === 0 && projects.length === 0 && !adding
              ? t("sidebar.emptyProjects")
              : t("sidebar.noMatches")}
          </div>
        )}

        {sections.map((section) => {
          const sectionExpanded = searching || expandedSections.has(section.id);
          return (
            <div key={section.id} className="mb-1.5">
              <button
                type="button"
                onClick={() => toggleSection(section.id)}
                className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-fg-muted transition hover:bg-panel/60 hover:text-fg"
              >
                <ChevronDown
                  size={13}
                  className={cn("shrink-0 text-fg-subtle transition-transform", !sectionExpanded && "-rotate-90")}
                />
                {section.id === "personal" && <User size={13} className="shrink-0 text-accent" />}
                {section.id === "my_team" && <Users size={13} className="shrink-0 text-accent" />}
                {section.id === "joined" && <ListTree size={13} className="shrink-0 text-accent" />}
                {section.id === "local" && <FolderGit2 size={13} className="shrink-0 text-fg-subtle" />}
                <span className="flex-1 truncate">{section.label}</span>
                <span className="rounded-full bg-raised px-1.5 py-px font-mono text-[10px] text-fg-muted">
                  {section.groups.length}
                </span>
              </button>

              {sectionExpanded && (
                <div className="mt-1 pl-1">
                  {section.groups.map(({ project, items }) => {
                    const isCollapsed = !searching && !expandedPaths.has(project.path);
                    const hasActive = items.some((s) => s.id === activeId);
                    return (
                      <div key={project.path} className="mb-1">
                        {/* Project row (level 1) */}
                        <div
                          className={cn(
                            "group flex cursor-pointer items-start gap-1.5 rounded-xl border px-2 py-2 transition",
                            hasActive ? "border-line-strong/70 bg-panel/70" : "border-transparent hover:bg-panel/50",
                          )}
                          onClick={() => toggle(project.path)}
                        >
                          <ChevronDown
                            size={14}
                            className={cn(
                              "mt-0.5 shrink-0 text-fg-subtle transition-transform",
                              isCollapsed && "-rotate-90",
                            )}
                          />
                          {project.edaProjectUuid ? (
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
                            </div>
                            <div className="truncate font-mono text-[10.5px] text-fg-faint">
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
                          <div className="ml-[17px] mt-1.5 border-l border-line/80 pl-1.5">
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
                                const itemIds = new Set(items.map((x) => x.id));
                                const childrenByParent = new Map<string, SessionListItem[]>();
                                const roots: SessionListItem[] = [];
                                for (const item of items) {
                                  if (item.parentSessionId && itemIds.has(item.parentSessionId)) {
                                    const list = childrenByParent.get(item.parentSessionId) ?? [];
                                    list.push(item);
                                    childrenByParent.set(item.parentSessionId, list);
                                  } else {
                                    roots.push(item);
                                  }
                                }

                                return roots.map((s) => {
                                  const active = s.id === activeId;
                                  const children = childrenByParent.get(s.id) ?? [];
                                  const parentCollapsed = !searching && collapsedParents.has(s.id);
                                  return (
                                    <div key={s.id} className="mb-0.5">
                                      {/* Level 2: Main session */}
                                      <div
                                        className={cn(
                                          "group/s cursor-pointer rounded-lg border px-2 py-2 transition",
                                          active ? "border-line-strong bg-panel" : "border-transparent hover:bg-panel/60",
                                        )}
                                        onClick={() => onSelect(s.id)}
                                      >
                                        <div className="flex items-start gap-1">
                                          {children.length > 0 && (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                toggleParent(s.id);
                                              }}
                                              className="mt-0.5 rounded p-0.5 text-fg-subtle hover:bg-raised hover:text-fg"
                                            >
                                              <ChevronDown
                                                size={12}
                                                className={cn("transition-transform", parentCollapsed && "-rotate-90")}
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
                                                )}
                                              >
                                                {s.name}
                                              </span>
                                              {children.length > 0 && (
                                                <span className="shrink-0 rounded-full bg-raised px-1.5 py-px font-mono text-[9.5px] text-fg-muted">
                                                  {children.length}
                                                </span>
                                              )}
                                            </div>
                                            {s.preview && (
                                              <div className="mt-0.5 truncate text-[11px] text-fg-subtle">
                                                {truncate(s.preview, 56)}
                                              </div>
                                            )}
                                            <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-fg-subtle">
                                              <span>{timeAgo(s.updatedAt)}</span>
                                              {s.messageCount > 0 && <span>· {t("sidebar.msgs", { count: s.messageCount })}</span>}
                                              {s.modelId && (
                                                <span className="truncate font-mono">· {s.modelId.split("/").pop()}</span>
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
                                      {children.length > 0 && !parentCollapsed && (
                                        <div className="ml-3.5 mt-1 border-l border-line/70 pl-1.5">
                                          {children.map((sub) => {
                                            const subActive = sub.id === activeId;
                                            return (
                                              <div
                                                key={sub.id}
                                                className={cn(
                                                  "group/sub mb-0.5 cursor-pointer rounded-lg border px-2 py-1.5 transition",
                                                  subActive
                                                    ? "border-line-strong bg-panel"
                                                    : "border-transparent hover:bg-panel/60",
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
                                                        )}
                                                      >
                                                        {sub.name}
                                                      </span>
                                                    </div>
                                                    {sub.preview && (
                                                      <div className="mt-0.5 truncate text-[10.5px] text-fg-subtle">
                                                        {truncate(sub.preview, 48)}
                                                      </div>
                                                    )}
                                                    <div className="mt-0.5 flex items-center gap-1.5 text-[9.5px] text-fg-subtle">
                                                      <span>{timeAgo(sub.updatedAt)}</span>
                                                      {sub.messageCount > 0 && (
                                                        <span>· {t("sidebar.msgs", { count: sub.messageCount })}</span>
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

      <div className="flex items-center justify-between border-t border-line/70 px-3 py-2 text-[11px] text-fg-faint">
        {onOpenSettings ? (
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
          >
            <Settings size={14} />
            <span>{t("nav.settings")}</span>
          </button>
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
