"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, Menu, PanelLeft, TriangleAlert, Activity, FolderTree, GitBranch } from "lucide-react";
import { pinion } from "@/lib/client";
import type {
  EdaWorkspaceProjectsSnapshot,
  ProcessLimits,
  ProjectInfo,
  RunningProcessInfo,
  SessionListItem,
} from "@/lib/control/types";
import { MOBILE_QUERY, nextRightPanel, nextSidebarUser, type RightPanelKind } from "@/lib/layout";
import { sessionProcessStates, type SessionProcessState } from "@/lib/control/types";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useProjects } from "@/hooks/useProjects";
import { cn } from "@/lib/utils";
import { ChatView } from "./ChatView";
import { FileBrowser, type FilePanelMode } from "./FileBrowser";
import { GitPanel } from "./GitPanel";
import { NewSessionModal } from "./NewSessionModal";
import { ProcessPanel, SERVER_PROCESS_KEY } from "./ProcessPanel";
import { SettingsModal } from "./SettingsModal";
import { Sidebar } from "./Sidebar";
import { ThemeProvider } from "./ThemeProvider";
import { I18nProvider, useI18n } from "./I18nProvider";

export function AppShell() {
  return (
    <I18nProvider>
      <ThemeProvider>
        <AppShellContent />
      </ThemeProvider>
    </I18nProvider>
  );
}

function AppShellContent() {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [newModal, setNewModal] = useState<{
    cwd: string;
    parentSessionId?: string;
    parentName?: string;
  } | null>(null);
  const { projects, refresh: refreshProjects, pin, unpin } = useProjects();
  const [edaWorkspace, setEdaWorkspace] = useState<EdaWorkspaceProjectsSnapshot>({
    connected: false,
    workspaceName: null,
    currentProjectUuid: null,
    projects: [],
  });
  const [edaSyncing, setEdaSyncing] = useState(false);

  const syncEdaProjects = useCallback(async (force = false) => {
    setEdaSyncing(true);
    try {
      const res = await fetch(`/api/eda/projects${force ? "?force=1" : ""}`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = (await res.json()) as EdaWorkspaceProjectsSnapshot;
        setEdaWorkspace({
          connected: Boolean(data.connected),
          workspaceName: data.workspaceName ?? null,
          currentProjectUuid: data.currentProjectUuid ?? null,
          projects: Array.isArray(data.projects) ? data.projects : [],
        });
      }
    } catch {
      /* ignore transient */
    } finally {
      setEdaSyncing(false);
    }
  }, []);

  // Auto-probe every 2s while disconnected; stops immediately once connected
  useEffect(() => {
    if (edaWorkspace.connected) return;
    const timer = setInterval(() => {
      void syncEdaProjects(false);
    }, 2000);
    return () => clearInterval(timer);
  }, [edaWorkspace.connected, syncEdaProjects]);

  const mergedProjects = useMemo<ProjectInfo[]>(() => {
    const byPath = new Map<string, ProjectInfo>();
    for (const ep of edaWorkspace.projects) {
      const norm = ep.shadowPath.replace(/\\/g, "/");
      const count = sessions.filter((s) => s.cwd.replace(/\\/g, "/") === norm).length;
      byPath.set(norm, {
        path: norm,
        name: ep.name,
        pinned: false,
        missing: false,
        sessionCount: count,
        updatedAt: Date.now(),
        edaProjectUuid: ep.uuid,
        isEdaCurrent: ep.isCurrent,
        edaTeamCategory: ep.teamCategory ?? "personal",
        edaTeamName: ep.teamName,
      });
    }
    for (const p of projects) {
      const norm = p.path.replace(/\\/g, "/");
      if (byPath.has(norm)) {
        const existing = byPath.get(norm)!;
        byPath.set(norm, {
          ...existing,
          pinned: p.pinned,
          sessionCount: Math.max(existing.sessionCount, p.sessionCount),
          updatedAt: p.updatedAt,
        });
      } else {
        byPath.set(norm, p);
      }
    }
    return Array.from(byPath.values());
  }, [edaWorkspace.projects, projects, sessions]);
  // The session inherits the workspace's display name: the project row's
  // name when the folder is a known project, the folder name otherwise.
  const newModalWorkspaceName = useMemo(() => {
    if (!newModal) return "";
    const norm = newModal.cwd.replace(/\\/g, "/");
    const project = mergedProjects.find((p) => p.path.replace(/\\/g, "/") === norm);
    if (project?.name) return project.name;
    const parts = norm.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? "";
  }, [newModal, mergedProjects]);
  const [defaultCwd, setDefaultCwd] = useState("");
  const [piInfo, setPiInfo] = useState<{ piVersion: string | null; piAvailable: boolean } | null>(null);
  // Tri-state: null = follow the CSS default (drawer hidden on mobile,
  // panel shown on desktop). Identical on server and first client render,
  // so no hydration mismatch; explicit only after user interaction.
  const [sidebarOpen, setSidebarOpen] = useState<boolean | null>(null);
  const isMobile = useMediaQuery(MOBILE_QUERY);

  // Right-side rails: Files and Git share one slot, always start collapsed
  // (never restored from storage) and only one can be open at a time.
  const [rightPanel, setRightPanel] = useState<RightPanelKind>("closed");
  const [panelMode, setPanelMode] = useState<FilePanelMode>("docked");

  const toggleRightPanel = useCallback((which: "files" | "git") => {
    setRightPanel((current) => nextRightPanel(current, which));
  }, []);

  const closeRightPanel = useCallback(() => {
    setRightPanel("closed");
    setPanelMode("docked");
  }, []);

  // Running pi processes: polled for the strip badge and the process panel.
  const [processes, setProcesses] = useState<RunningProcessInfo[]>([]);
  const [processLimits, setProcessLimits] = useState<ProcessLimits>({
    maxProcesses: 0,
    idleTimeoutMs: 0,
  });
  const [procPanelOpen, setProcPanelOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [procLoading, setProcLoading] = useState(false);
  const [procBusyKey, setProcBusyKey] = useState<string | null>(null);

  const loadProcesses = useCallback(async (showSpinner = false) => {
    if (showSpinner) setProcLoading(true);
    try {
      const data = await pinion.processes.list();
      setProcesses(data.processes ?? []);
      if (data.limits) setProcessLimits(data.limits);
    } catch {
      /* ignore transient */
    } finally {
      if (showSpinner) setProcLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProcesses();
    const t = setInterval(() => void loadProcesses(), 5000);
    return () => clearInterval(t);
  }, [loadProcesses]);

  // Sidebar dots: which sessions have a pi process attached, and whether the
  // agent is working in it. Derived from the same poll as the process panel.
  const processStates = useMemo<Record<string, SessionProcessState>>(
    () => sessionProcessStates(processes),
    [processes],
  );

  const stopProcess = useCallback(
    async (sessionId: string | null, force: boolean) => {
      const what = sessionId === null ? t("proc.whatServer") : t("proc.whatSession");
      const question = force
        ? t("proc.confirmForce", { what })
        : t("proc.confirmStop", { what });
      if (!confirm(question)) return;
      const key = sessionId ?? SERVER_PROCESS_KEY;
      setProcBusyKey(key);
      try {
        await pinion.processes.stop(sessionId, { force });
        await loadProcesses();
      } finally {
        setProcBusyKey(null);
      }
    },
    [loadProcesses],
  );

  // On mobile the sidebar is an overlay drawer — dismiss it on navigation.
  const closeDrawerOnMobile = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const refresh = useCallback(async () => {
    try {
      const list = await pinion.sessions.list();
      setSessions(list);
      if (!activeId && list.length > 0) {
        setActiveId(list[0].id);
      }
    } catch {
      /* ignore */
    }
  }, [activeId]);

  useEffect(() => {
    void refresh();
    void syncEdaProjects();
    void pinion.health
      .get()
      .then((health) => {
        setDefaultCwd(health.defaultCwd);
        setPiInfo({ piVersion: health.piVersion, piAvailable: health.piAvailable });
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the sidebar preview fresh when switching sessions.
  useEffect(() => {
    if (!activeId) return;
    const t = setTimeout(() => void refresh(), 2500);
    return () => clearTimeout(t);
  }, [activeId, refresh]);

  // Immediately refresh sidebar when a backend-dispatched subsession appears in live processes.
  useEffect(() => {
    const known = new Set(sessions.map((s) => s.id));
    const hasUnknownLive = Object.keys(processStates).some((id) => !known.has(id));
    if (hasUnknownLive) {
      void refresh();
    }
  }, [processStates, sessions, refresh]);

  // Lightly keep sidebar session list/previews synced while any agent process is working.
  useEffect(() => {
    const anyWorking = Object.values(processStates).some((st) => st === "working");
    if (!anyWorking) return;
    const interval = setInterval(() => void refresh(), 4000);
    return () => clearInterval(interval);
  }, [processStates, refresh]);

  // Cmd/Ctrl+Shift+E toggles the file browser, Cmd/Ctrl+Shift+G the git rail
  // (mirrors VS Code). Opening one swaps the shared right-side slot.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== "e" && key !== "g") return;
      e.preventDefault();
      toggleRightPanel(key === "e" ? "files" : "git");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleRightPanel]);

  const activeCwd = sessions.find((s) => s.id === activeId)?.cwd ?? "";

  const remove = async (id: string) => {
    if (!confirm(t("sidebar.deleteConfirm"))) return;
    try {
      await pinion.sessions.delete(id);
    } catch {
      /* ignore */
    }
    setSessions((s) => s.filter((x) => x.id !== id));
    void refreshProjects();
    if (activeId === id) {
      const rest = sessions.filter((x) => x.id !== id);
      setActiveId(rest[0]?.id ?? null);
    }
  };

  return (
    <div className="flex h-dvh overflow-hidden bg-app text-fg">
      {sidebarOpen === true && isMobile && (
        <div
          className="fixed inset-0 z-30 bg-overlay/60 backdrop-blur-[1px] md:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden
        />
      )}
      <Sidebar
        sessions={sessions}
        projects={mergedProjects}
        activeId={activeId}
        open={sidebarOpen}
        processStates={processStates}
        edaConnected={edaWorkspace.connected}
        edaWorkspaceName={edaWorkspace.workspaceName}
        edaSyncing={edaSyncing}
        onSyncEda={() => void syncEdaProjects(true)}
        onOpenSettings={() => {
          setSettingsOpen(true);
          closeDrawerOnMobile();
        }}
        onClose={() => setSidebarOpen(false)}
        onSelect={(id) => {
          setActiveId(id);
          closeDrawerOnMobile();
        }}
        onNew={() => {
          setNewModal({ cwd: defaultCwd });
          closeDrawerOnMobile();
        }}
        onNewInProject={(cwd) => {
          setNewModal({ cwd });
          closeDrawerOnMobile();
        }}
        onNewSubSession={(parent) => {
          setNewModal({
            cwd: parent.cwd,
            parentSessionId: parent.id,
            parentName: parent.name,
          });
          closeDrawerOnMobile();
        }}
        onDelete={(id) => void remove(id)}
        onPinProject={pin}
        onUnpinProject={(p) => void unpin(p)}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Slim top strip */}
        <div className="flex shrink-0 items-center gap-2 border-b border-line/60 bg-app px-3 py-1.5">
          <button
            onClick={() => setSidebarOpen((prev) => nextSidebarUser(prev, isMobile))}
            className="rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised hover:text-fg"
            title={t("nav.toggleSidebar")}
          >
            {/* CSS-owned so SSR and the first client render agree. */}
            <Menu size={15} className="md:hidden" />
            <PanelLeft size={15} className="hidden md:block" />
          </button>
          <span className="flex items-center gap-1.5 text-[12px] font-semibold tracking-tight">
            <span className="flex h-5 w-5 items-center justify-center rounded-md bg-primary text-primary-fg">
              <Bot size={13} />
            </span>
            Pinion
          </span>
          <span className="hidden text-[11px] text-fg-faint sm:inline">
            {t("app.subtitle")} · {piInfo?.piVersion ?? "pi --mode rpc"}
          </span>
          {piInfo && !piInfo.piAvailable && (
            <span className="flex items-center gap-1 rounded-md bg-danger/10 px-2 py-0.5 text-[11px] text-danger-soft">
              <TriangleAlert size={11} /> {t("app.piMissing")}
            </span>
          )}
          <button
            type="button"
            onClick={() => toggleRightPanel("files")}
            disabled={!activeId}
            title={t("nav.toggleFiles")}
            className={cn(
              "ml-auto flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-40",
              rightPanel === "files"
                ? "bg-raised text-fg"
                : "text-fg-muted hover:bg-raised hover:text-fg",
            )}
          >
            <FolderTree size={13} />
            <span className="hidden sm:inline">{t("nav.files")}</span>
          </button>
          <button
            type="button"
            onClick={() => toggleRightPanel("git")}
            disabled={!activeId}
            title={t("nav.toggleGit")}
            className={cn(
              "flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-40",
              rightPanel === "git"
                ? "bg-raised text-fg"
                : "text-fg-muted hover:bg-raised hover:text-fg",
            )}
          >
            <GitBranch size={13} />
            <span className="hidden sm:inline">{t("nav.git")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setProcPanelOpen(true);
              void loadProcesses(true);
            }}
            title={t("nav.runningProcesses")}
            className="flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg"
          >
            <Activity size={13} />
            <span className="hidden sm:inline">{t("nav.processes")}</span>
            {processes.length > 0 && (
              <span className="rounded-full bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                {processes.length}
              </span>
            )}
          </button>
        </div>

        {activeId ? (
          <div className="min-h-0 flex-1">
            <ChatView
              key={activeId}
              sessionId={activeId}
              onRenamed={() => {
                void refresh();
                void refreshProjects();
              }}
              onSessionCloned={(id) => {
                void refresh().then(() => setActiveId(id));
                void refreshProjects();
              }}
            />
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <div className="text-center">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-panel">
                <Bot size={20} className="text-fg-secondary" />
              </div>
              <h2 className="text-[15px] font-semibold">{t("empty.noSession")}</h2>
              <p className="mt-1 text-[12.5px] text-fg-subtle">{t("empty.noSessionDesc")}</p>
              <button
                onClick={() => setNewModal({ cwd: defaultCwd })}
                className="mt-4 rounded-xl bg-primary px-4 py-2 text-[13px] font-medium text-primary-fg hover:bg-primary-hover"
              >
                {t("action.newSession")}
              </button>
            </div>
          </div>
        )}
      </div>
      {rightPanel === "files" && activeId && activeCwd && (
        <FileBrowser
          key={activeId}
          sessionId={activeId}
          cwd={activeCwd}
          mode={panelMode}
          onClose={closeRightPanel}
          onCollapse={() => setPanelMode("docked")}
          onExpand={() => setPanelMode("full")}
        />
      )}
      {rightPanel === "git" && activeId && activeCwd && (
        <GitPanel
          key={activeId}
          sessionId={activeId}
          cwd={activeCwd}
          mode={panelMode}
          onClose={closeRightPanel}
          onCollapse={() => setPanelMode("docked")}
          onExpand={() => setPanelMode("full")}
        />
      )}

      {procPanelOpen && (
        <ProcessPanel
          processes={processes}
          limits={processLimits}
          loading={procLoading}
          busyKey={procBusyKey}
          onStop={(id, force) => void stopProcess(id, force)}
          onRefresh={() => void loadProcesses(true)}
          onClose={() => setProcPanelOpen(false)}
        />
      )}

      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}

      {newModal && (
        <NewSessionModal
          defaultCwd={defaultCwd}
          initialCwd={newModal.cwd}
          parentSessionId={newModal.parentSessionId}
          parentName={newModal.parentName}
          workspaceName={newModalWorkspaceName}
          onClose={() => setNewModal(null)}
          onCreated={(id) => {
            setNewModal(null);
            void refresh().then(() => setActiveId(id));
            void refreshProjects();
          }}
        />
      )}
    </div>
  );
}
