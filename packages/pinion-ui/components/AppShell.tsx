"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BellRing,
  CircuitBoard,
  Bot,
  FolderTree,
  GitBranch,
  Menu,
  PanelLeft,
  Timer,
  TriangleAlert,
  Volume2,
  VolumeX,
} from "lucide-react";
import { pinion } from "@/lib/client";
import {
  inferSessionDomain,
  sessionProcessStates,
  type DesignDomain,
  type EdaWorkspaceProjectsSnapshot,
  type PcbSessionRole,
  type ProcessLimits,
  type ProjectInfo,
  type RunningProcessInfo,
  type SessionListItem,
  type SessionProcessState,
  type SessionRole,
} from "@/lib/control/types";
import { MOBILE_QUERY, nextRightPanel, nextSidebarUser, type RightPanelKind } from "@/lib/layout";
import { playAckChime, writeAttentionPrefs } from "@/lib/attention";
import { useAskUserAfkSettings } from "@/hooks/useAskUserAfk";
import { useAttention, useAttentionPrefs } from "@/hooks/useAttention";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useProjects } from "@/hooks/useProjects";
import { cn } from "@/lib/utils";
import { AmbientBackdrop } from "./AmbientBackdrop";
import { AttentionStrip, AwaitingDot } from "./AttentionStrip";
import { ChatView } from "./ChatView";
import { FileBrowser, type FilePanelMode } from "./FileBrowser";
import { GitPanel } from "./GitPanel";
import { MigrationModal } from "./MigrationModal";
import { NewSessionModal } from "./NewSessionModal";
import { PartsMemoryModal } from "./PartsMemoryModal";
import { PcbWorkflowGuideBar } from "./pcb/PcbWorkflowGuideBar";
import { ProcessPanel, SERVER_PROCESS_KEY } from "./ProcessPanel";
import { SettingsModal, type NavSection } from "./SettingsModal";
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
  const pendingSessionRef = useRef<string | null>(null);
  const [newModal, setNewModal] = useState<{
    cwd: string;
    domain?: DesignDomain;
    role?: SessionRole;
    parentSessionId?: string;
    parentName?: string;
    parentDomain?: DesignDomain;
  } | null>(null);
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeId) ?? null,
    [sessions, activeId],
  );
  const activeDomain: DesignDomain | null = activeSession ? inferSessionDomain(activeSession) : null;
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
  const [piInfo, setPiInfo] = useState<{
    appVersion?: string | null;
    piVersion: string | null;
    piAvailable: boolean;
  } | null>(null);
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

  // Running pi processes: polled for the strip badge, ACK alerts, and process panel.
  const [processes, setProcesses] = useState<RunningProcessInfo[]>([]);
  const [processesReady, setProcessesReady] = useState(false);
  const [processLimits, setProcessLimits] = useState<ProcessLimits>({
    maxProcesses: 0,
    idleTimeoutMs: 0,
  });
  const [procPanelOpen, setProcPanelOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<NavSection | undefined>(undefined);
  const [partsMemoryOpen, setPartsMemoryOpen] = useState(false);
  const [migrationOpen, setMigrationOpen] = useState(false);
  // Bumped after a migration so the sidebar re-reads the `.eprj3` snapshot.
  const [environmentToken, setEnvironmentToken] = useState(0);
  const [procLoading, setProcLoading] = useState(false);
  const [procBusyKey, setProcBusyKey] = useState<string | null>(null);

  const loadProcesses = useCallback(async (showSpinner = false) => {
    if (showSpinner) setProcLoading(true);
    try {
      const data = await pinion.processes.list();
      setProcesses(data.processes ?? []);
      if (data.limits) setProcessLimits(data.limits);
      setProcessesReady(true);
    } catch {
      /* ignore transient */
    } finally {
      if (showSpinner) setProcLoading(false);
    }
  }, []);

  // Sidebar dots: which sessions have a pi process attached, and whether the
  // agent is working or waiting on an ACK. Derived from the same poll.
  const processStates = useMemo<Record<string, SessionProcessState>>(
    () => sessionProcessStates(processes),
    [processes],
  );

  const anyActiveProcess = useMemo(
    () => Object.values(processStates).some((st) => st === "working" || st === "awaiting"),
    [processStates],
  );

  useEffect(() => {
    void loadProcesses();
    const intervalMs = anyActiveProcess ? 2000 : 5000;
    const t = setInterval(() => void loadProcesses(), intervalMs);
    return () => clearInterval(t);
  }, [loadProcesses, anyActiveProcess]);

  const attentionPrefs = useAttentionPrefs();
  const afkSettings = useAskUserAfkSettings();
  const openSession = useCallback(
    (id: string) => {
      pendingSessionRef.current = null;
      setActiveId(id);
      if (isMobile) setSidebarOpen(false);
    },
    [isMobile],
  );
  const { alerts, visibleAlerts, dismiss: dismissAlert } = useAttention({
    processes,
    sessions,
    activeId,
    ready: processesReady,
    onOpen: openSession,
  });

  const toggleSound = useCallback(() => {
    const next = { ...attentionPrefs, sound: !attentionPrefs.sound };
    writeAttentionPrefs(next);
    if (next.sound) playAckChime(next.volume);
  }, [attentionPrefs]);

  const jumpToOldestAck = useCallback(() => {
    const target = alerts.find((a) => a.sessionId !== activeId) ?? alerts[0];
    if (target) openSession(target.sessionId);
  }, [alerts, activeId, openSession]);

  const sidebarHidden = isMobile ? sidebarOpen !== true : sidebarOpen === false;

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
      const urlRequested =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("session")?.trim() || null
          : null;
      const requested = pendingSessionRef.current ?? (!activeId ? urlRequested : null);
      if (requested) {
        if (list.some((item) => item.id === requested)) {
          setActiveId(requested);
          pendingSessionRef.current = null;
        }
        return;
      }
      if (!activeId && list.length > 0) {
        setActiveId(list[0].id);
      }
    } catch {
      /* ignore */
    }
  }, [activeId]);

  // Record initial `/?session=<id>` on mount so `refresh()` selects it without hydration mismatch.
  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get("session")?.trim();
    if (initial) {
      pendingSessionRef.current = initial;
    }
  }, []);

  // Support deep-linking (`/?session=<id>`), Electron PCB panel handoff (`pinion:open-session`),
  // and cross-tab BroadcastChannel navigation from `/pcb-layout`.
  useEffect(() => {
    const navigateToSession = (rawId: string | null | undefined) => {
      const id = typeof rawId === "string" ? rawId.trim() : "";
      if (!id) return;
      pendingSessionRef.current = id;
      setActiveId(id);
      if (isMobile) setSidebarOpen(false);
      void refresh();
    };

    const onCustomEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail;
      navigateToSession(detail?.sessionId);
    };

    const onPopState = () => {
      const id = new URLSearchParams(window.location.search).get("session");
      navigateToSession(id);
    };

    window.addEventListener("pinion:open-session", onCustomEvent);
    window.addEventListener("popstate", onPopState);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel("pinion-session-nav");
        channel.onmessage = (msg) => {
          const data = msg.data as { type?: string; sessionId?: string } | null;
          if (data?.type === "open-session") {
            navigateToSession(data.sessionId);
          }
        };
      } catch {
        channel = null;
      }
    }

    return () => {
      window.removeEventListener("pinion:open-session", onCustomEvent);
      window.removeEventListener("popstate", onPopState);
      try {
        channel?.close();
      } catch {
        /* ignore */
      }
    };
  }, [isMobile, refresh]);

  useEffect(() => {
    void refresh();
    void syncEdaProjects();
    void pinion.health
      .get()
      .then((health) => {
        setDefaultCwd(health.defaultCwd);
        setPiInfo({
          appVersion: health.appVersion ?? null,
          piVersion: health.piVersion,
          piAvailable: health.piAvailable,
        });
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
    if (!anyActiveProcess) return;
    const interval = setInterval(() => void refresh(), 4000);
    return () => clearInterval(interval);
  }, [anyActiveProcess, refresh]);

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
    <div className="isolate relative flex h-dvh overflow-hidden text-fg">
      <AmbientBackdrop />
      {sidebarOpen === true && isMobile && (
        <div
          className="modal-scrim-in glass-scrim fixed inset-0 z-30 md:hidden"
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
        alerts={visibleAlerts}
        onDismissAlert={dismissAlert}
        edaConnected={edaWorkspace.connected}
        edaWorkspaceName={edaWorkspace.workspaceName}
        edaSyncing={edaSyncing}
        onSyncEda={() => void syncEdaProjects(true)}
        onOpenSettings={() => {
          setSettingsSection(undefined);
          setSettingsOpen(true);
          closeDrawerOnMobile();
        }}
        onOpenPartsMemory={() => {
          setPartsMemoryOpen(true);
          closeDrawerOnMobile();
        }}
        onOpenMigration={() => {
          setMigrationOpen(true);
          closeDrawerOnMobile();
        }}
        environmentToken={environmentToken}
        onClose={() => setSidebarOpen(false)}
        onSelect={(id) => {
          setActiveId(id);
          closeDrawerOnMobile();
        }}
        onNew={() => {
          setNewModal({ cwd: defaultCwd, domain: activeDomain ?? "sch" });
          closeDrawerOnMobile();
        }}
        onNewInProject={(cwd, domain) => {
          setNewModal({ cwd, domain: domain ?? activeDomain ?? "sch" });
          closeDrawerOnMobile();
        }}
        onNewSubSession={(parent) => {
          const parentDomain = inferSessionDomain(parent);
          setNewModal({
            cwd: parent.cwd,
            domain: parentDomain,
            parentSessionId: parent.id,
            parentName: parent.name,
            parentDomain,
          });
          closeDrawerOnMobile();
        }}
        onDelete={(id) => void remove(id)}
        onPinProject={pin}
        onUnpinProject={(p) => void unpin(p)}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Slim frosted liquid-glass top strip */}
        <div className="glass-chrome flex h-11 shrink-0 items-center gap-2 border-b px-3">
          <button
            onClick={() => setSidebarOpen((prev) => nextSidebarUser(prev, isMobile))}
            className="btn-press rounded-lg p-1.5 text-fg-muted transition hover:bg-raised/70 hover:text-fg"
            title={t("nav.toggleSidebar")}
          >
            {/* CSS-owned so SSR and the first client render agree. */}
            <Menu size={15} className="md:hidden" />
            <PanelLeft size={15} className="hidden md:block" />
          </button>
          <span className="group/brand flex items-center gap-2 text-[12.5px] font-semibold tracking-tight text-fg">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-primary text-primary-fg shadow-[0_2px_10px_-2px_var(--pinion-shadow-color)] transition-transform duration-200 group-hover/brand:scale-105">
              <Bot size={13} />
            </span>
            EDA Pi agent
          </span>
          <span className="hidden items-center gap-1.5 sm:inline-flex">
            <span className="text-[11.5px] text-fg-subtle">{t("app.subtitle")}</span>
            <span
              className="glass-pill rounded-md border px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-subtle"
              title={
                piInfo?.piVersion
                  ? `EDA Pi agent ${piInfo.appVersion ? `v${piInfo.appVersion}` : ""} · Pi CLI ${piInfo.piVersion}`.trim()
                  : undefined
              }
            >
              {piInfo?.appVersion ? `v${piInfo.appVersion}` : (piInfo?.piVersion ?? "pi --mode rpc")}
            </span>
          </span>
          {piInfo && !piInfo.piAvailable && (
            <span className="flex items-center gap-1 rounded-md border border-danger/25 bg-danger/10 px-2 py-0.5 text-[11px] text-danger-soft">
              <TriangleAlert size={11} /> {t("app.piMissing")}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {afkSettings.enabled && (
              <button
                type="button"
                onClick={() => {
                  setSettingsSection("general");
                  setSettingsOpen(true);
                }}
                title={t("afk.pillTitle", { sec: afkSettings.timeoutSec })}
                className="btn-press hidden shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/12 px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-accent transition hover:border-accent/70 hover:bg-accent/20 sm:flex"
              >
                <Timer size={11.5} />
                <span>{t("afk.pillActive", { sec: afkSettings.timeoutSec })}</span>
              </button>
            )}
            {alerts.length > 0 && (
              <button
                type="button"
                onClick={jumpToOldestAck}
                title={t("ack.pillTitle")}
                className="ack-pill-pop btn-press flex shrink-0 items-center gap-1.5 rounded-full border border-attention/45 bg-attention-surface/85 px-2.5 py-1 text-[11.5px] font-semibold text-attention shadow-[0_0_22px_-6px_var(--pinion-attention)] backdrop-blur-md transition hover:border-attention/75 hover:bg-attention/20"
              >
                <AwaitingDot />
                <BellRing size={12} className="ack-bell shrink-0" />
                <span className="tabular-nums">{t("ack.pill", { count: alerts.length })}</span>
              </button>
            )}
            <div className="glass-pill flex shrink-0 items-center gap-0.5 rounded-xl border p-0.5">
              <button
                type="button"
                onClick={toggleSound}
                title={attentionPrefs.sound ? t("ack.soundOn") : t("ack.soundOff")}
                aria-label={attentionPrefs.sound ? t("ack.soundOn") : t("ack.soundOff")}
                className={cn(
                  "btn-press flex shrink-0 items-center justify-center rounded-lg px-2 py-1 transition",
                  attentionPrefs.sound
                    ? alerts.length > 0
                      ? "bg-attention/15 text-attention hover:bg-attention/25"
                      : "text-fg-muted hover:bg-raised/60 hover:text-fg"
                    : "text-fg-faint hover:bg-raised/60 hover:text-fg-muted",
                )}
              >
                {attentionPrefs.sound ? <Volume2 size={13} /> : <VolumeX size={13} />}
              </button>
              <a
                href="/pcb-layout" target="_blank" rel="noopener noreferrer"
                title="PCB 外围整理 · 读取嘉立创当前选区"
                className={cn(
                  "btn-press hidden shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition sm:flex",
                  activeDomain === "pcb"
                    ? "border border-success/35 bg-success/12 text-success shadow-[0_1px_2px_var(--pinion-shadow-color)] hover:bg-success/20"
                    : "text-fg-muted hover:bg-raised/60 hover:text-fg",
                )}
              >
                <CircuitBoard size={13} />PCB
              </a>
              <button
                type="button"
                onClick={() => toggleRightPanel("files")}
                disabled={!activeId}
                title={t("nav.toggleFiles")}
                className={cn(
                  "btn-press flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-40",
                  rightPanel === "files"
                    ? "bg-raised text-fg shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                    : "text-fg-muted hover:bg-raised/60 hover:text-fg",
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
                  "btn-press flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-40",
                  rightPanel === "git"
                    ? "bg-raised text-fg shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                    : "text-fg-muted hover:bg-raised/60 hover:text-fg",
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
                className="btn-press flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium text-fg-muted transition hover:bg-raised/60 hover:text-fg"
              >
                <Activity
                  size={13}
                  className={cn(
                    alerts.length > 0
                      ? "text-attention"
                      : processes.length > 0 && "text-success",
                  )}
                />
                <span className="hidden sm:inline">{t("nav.processes")}</span>
                {processes.length > 0 && (
                  <span
                    className={cn(
                      "rounded-full px-1.5 py-px font-mono text-[10px] font-semibold tabular-nums",
                      alerts.length > 0
                        ? "bg-attention/20 text-attention"
                        : "bg-success/15 text-success",
                    )}
                  >
                    {processes.length}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>

        {activeId && activeDomain === "pcb" && activeCwd && (
          <PcbWorkflowGuideBar
            cwd={activeCwd}
            sessions={sessions}
            activeSessionId={activeId}
            activeRole={activeSession?.agentRole}
            onOpenSession={openSession}
            onCreateRoleSession={(role) =>
              setNewModal({ cwd: activeCwd, domain: "pcb", role })
            }
          />
        )}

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
              onDialogActivity={() => void loadProcesses()}
            />
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <div
              data-glass-glare=""
              className="glass-card greet-rise max-w-sm rounded-3xl border px-8 py-9 text-center"
            >
              <div className="empty-float mx-auto mb-4 flex h-13 w-13 items-center justify-center rounded-2xl border border-accent/25 bg-accent/10 shadow-[0_8px_24px_-10px_var(--pinion-accent)]">
                <Bot size={22} className="text-accent" />
              </div>
              <h2 className="text-[16px] font-semibold tracking-tight">{t("empty.noSession")}</h2>
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-fg-subtle">{t("empty.noSessionDesc")}</p>
              <button
                onClick={() => setNewModal({ cwd: defaultCwd })}
                className="btn-press mt-5 rounded-xl bg-primary px-4 py-2 text-[13px] font-medium text-primary-fg shadow-[0_6px_18px_-6px_var(--pinion-shadow-color)] hover:bg-primary-hover"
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

      {sidebarHidden && visibleAlerts.length > 0 && (
        <div className="pointer-events-none fixed right-4 top-14 z-30">
          <AttentionStrip
            alerts={visibleAlerts}
            onOpen={openSession}
            onDismiss={dismissAlert}
            variant="floating"
          />
        </div>
      )}

      {procPanelOpen && (
        <ProcessPanel
          processes={processes}
          limits={processLimits}
          loading={procLoading}
          busyKey={procBusyKey}
          onStop={(id, force) => void stopProcess(id, force)}
          onOpenSession={(id) => {
            openSession(id);
            setProcPanelOpen(false);
          }}
          onRefresh={() => void loadProcesses(true)}
          onClose={() => setProcPanelOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          initialSection={settingsSection}
          onClose={() => setSettingsOpen(false)}
          onOpenPartsMemory={() => {
            setSettingsOpen(false);
            setPartsMemoryOpen(true);
          }}
        />
      )}

      {partsMemoryOpen && (
        <PartsMemoryModal
          onClose={() => setPartsMemoryOpen(false)}
          onOpenMemorySettings={() => {
            setPartsMemoryOpen(false);
            setSettingsSection("memory");
            setSettingsOpen(true);
          }}
        />
      )}

      {migrationOpen && (
        <MigrationModal
          onClose={() => setMigrationOpen(false)}
          onMigrated={() => {
            // The import created real project folders: refresh the session
            // tree, the pinned project list and the `.eprj3` discovery.
            void refresh();
            void refreshProjects();
            void syncEdaProjects(true);
            setEnvironmentToken((n) => n + 1);
          }}
        />
      )}

      {newModal && (
        <NewSessionModal
          defaultCwd={defaultCwd}
          initialCwd={newModal.cwd}
          initialDomain={newModal.domain}
          initialRole={newModal.role}
          parentSessionId={newModal.parentSessionId}
          parentName={newModal.parentName}
          parentDomain={newModal.parentDomain}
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
