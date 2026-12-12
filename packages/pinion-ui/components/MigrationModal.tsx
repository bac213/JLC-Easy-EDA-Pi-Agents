"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  GitMerge,
  Check,
  CloudDownload,
  FolderOpen,
  HardDriveDownload,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { hasDesktopBridge, pickDirectory } from "@/lib/eda/desktop";
import {
  RUN_MODE_LABEL_KEY,
  isOnlineMode,
  normalizeEnvironment,
  normalizeWorkspaceProjects,
  type EdaEnvironmentSnapshot,
  type EdaRunMode,
  type OnlineBackup,
} from "@/lib/eda/environment";
import {
  EMPTY_MIGRATION_STATE,
  MIGRATION_ACTIONS,
  STATUS_LABEL_KEY,
  WORKSPACE_ACTIONS,
  formatBytes,
  importSummary,
  importedDirs,
  migrationCounts,
  normalizeMigrationState,
  sourceLabelKey,
  type ConflictPolicy,
  type ImportSummary,
  type MigrationItem,
  type MigrationItemStatus,
  type MigrationState,
} from "@/lib/eda/migration";
import { EdaMergeWorkbench } from "./EdaMergeWorkbench";
import { MERGE_SESSION_STATUS_LABEL_KEY } from "@/lib/eda/merge";
import { useI18n } from "./I18nProvider";

type Tab = "online" | "backup";
type Busy = "export" | "stage" | "import" | "clear" | "refresh" | "workspace" | null;

const MODE_STYLE: Record<EdaRunMode, string> = {
  online: "bg-info/15 text-info",
  half_offline: "bg-success/15 text-success",
  offline: "bg-warning/15 text-warning",
  unknown: "bg-raised text-fg-muted",
};

const STATUS_STYLE: Record<MigrationItemStatus, string> = {
  staged: "bg-raised text-fg-muted",
  imported: "bg-success/15 text-success",
  skipped: "bg-warning/15 text-warning",
  failed: "bg-danger/15 text-danger",
};

const BTN_GHOST =
  "btn-press flex items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45";
const BTN_PRIMARY =
  "btn-press flex items-center justify-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-45";
const INPUT_CLS =
  "min-w-0 flex-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none";

function formatWhen(iso: string | null, locale: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * 全在线 → 半离线 `.eprj3` 批量迁移向导.
 *
 * Three steps in one dialog: pick the source (cloud export or local `.zip` /
 * `.epro2` backups), review the daemon's staging queue, then import everything
 * as half-offline `.eprj3` project folders. Every daemon call goes through the
 * thin `/api/eda/*` proxies, so a stopped daemon degrades into a readable
 * banner instead of an error page.
 */
export function MigrationModal({
  onClose,
  onMigrated,
}: {
  onClose: () => void;
  /** Fired after a successful import so the sidebar refreshes its projects. */
  onMigrated?: () => void;
}) {
  const { t, locale } = useI18n();

  const [tab, setTab] = useState<Tab>("online");
  const [env, setEnv] = useState<EdaEnvironmentSnapshot | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [projectRows, setProjectRows] = useState<
    Array<{ uuid: string; name: string; isCurrent: boolean; team: string; shadowPath?: string }>
  >([]);
  const [state, setState] = useState<MigrationState>(EMPTY_MIGRATION_STATE);

  const [query, setQuery] = useState("");
  const [pickedUuids, setPickedUuids] = useState<string[]>([]);
  const [pickedBackups, setPickedBackups] = useState<string[]>([]);
  const [customDir, setCustomDir] = useState("");
  const [targetDir, setTargetDir] = useState("");
  const [conflict, setConflict] = useState<ConflictPolicy>("skip");
  const [migrateAgent, setMigrateAgent] = useState(true);
  const [initGit, setInitGit] = useState(true);

  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [mergeSessionId, setMergeSessionId] = useState<string | null>(null);

  const loadEnvironment = useCallback(async (force: boolean) => {
    const res = await fetch(`/api/eda/environment${force ? "?refresh=1" : ""}`, {
      cache: "no-store",
    });
    if (!res.ok) return;
    const raw = (await res.json().catch(() => null)) as unknown;
    setEnv(normalizeEnvironment(raw));
  }, []);

  const loadProjectRows = useCallback(async () => {
    const res = await fetch("/api/eda/projects", { cache: "no-store" });
    if (!res.ok) return;
    const snapshot = normalizeWorkspaceProjects(await res.json().catch(() => null));
    setProjectRows(
      snapshot.projects.map((p) => ({
        uuid: p.uuid,
        name: p.name,
        isCurrent: p.isCurrent,
        team: p.teamName || p.teamCategory || "",
        shadowPath: p.shadowPath || undefined,
      })),
    );
    setWorkspaceName(snapshot.workspaceName);
  }, []);

  const loadState = useCallback(async () => {
    const res = await fetch("/api/eda/migration", { cache: "no-store" });
    if (!res.ok) return EMPTY_MIGRATION_STATE;
    const next = normalizeMigrationState(await res.json().catch(() => null));
    setState(next);
    setTargetDir((prev) => prev || next.targetDefaultDir || "");
    return next;
  }, []);

  const refreshAll = useCallback(
    async (force: boolean) => {
      await Promise.all([loadEnvironment(force), loadProjectRows(), loadState()]);
    },
    [loadEnvironment, loadProjectRows, loadState],
  );

  useEffect(() => {
    void refreshAll(true);
  }, [refreshAll]);

  const jobRunning = state.activeJob?.status === "running";
  useEffect(() => {
    if (busy !== "export" && busy !== "import" && !jobRunning) return;
    const timer = setInterval(() => {
      void loadState();
    }, 1500);
    return () => clearInterval(timer);
  }, [busy, jobRunning, loadState]);

  const online = env ? isOnlineMode(env) : false;
  const daemonOffline = env ? !env.daemonOnline : false;

  const filteredProjects = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return projectRows;
    return projectRows.filter((p) =>
      `${p.name} ${p.team}`.toLowerCase().includes(needle),
    );
  }, [projectRows, query]);

  const counts = useMemo(() => migrationCounts(state.items), [state.items]);
  const activeMergeSession = useMemo(
    () => state.mergeSessions.find((session) => session.id === mergeSessionId) ?? null,
    [state.mergeSessions, mergeSessionId],
  );
  // Folders the import actually created — `git-init` / `checkpoint` need a real
  // `.eprj3` project directory, never the parent root.
  const portedDirs = useMemo(() => importedDirs(state.items), [state.items]);

  const pendingImportCount = counts.staged + counts.failed + counts.skipped;
  const canExport = online && pickedUuids.length > 0 && busy === null;
  const canStage = (pickedBackups.length > 0 || customDir.trim().length > 0) && busy === null;
  const canImport =
    !online && pendingImportCount > 0 && targetDir.trim().length > 0 && busy === null;

  const toggleUuid = (uuid: string) =>
    setPickedUuids((prev) => (prev.includes(uuid) ? prev.filter((x) => x !== uuid) : [...prev, uuid]));
  const toggleBackup = (zipPath: string) =>
    setPickedBackups((prev) =>
      prev.includes(zipPath) ? prev.filter((x) => x !== zipPath) : [...prev, zipPath],
    );

  const postMigration = async (payload: Record<string, unknown>) => {
    const res = await fetch("/api/eda/migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || (data && data.ok === false)) {
      throw new Error(
        (typeof data?.error === "string" && data.error) ||
          t("mig.actionFailed", { status: res.status }),
      );
    }
    return data;
  };

  const exportOnline = async () => {
    if (!canExport) return;
    setBusy("export");
    setError(null);
    setNotice(null);
    try {
      const selected = projectRows.filter((p) => pickedUuids.includes(p.uuid));
      await postMigration({
        action: MIGRATION_ACTIONS.exportOnline,
        projects: selected.map((p) => ({
          uuid: p.uuid,
          name: p.name,
          ...(p.team ? { teamName: p.team } : {}),
          ...(p.shadowPath ? { shadowPath: p.shadowPath } : {}),
        })),
      });
      setPickedUuids([]);
      await loadState();
      setNotice(t("mig.exported"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const stageBackups = async () => {
    if (!canStage) return;
    setBusy("stage");
    setError(null);
    setNotice(null);
    try {
      const backups = (env?.onlineBackups ?? []).filter((b: OnlineBackup) =>
        pickedBackups.includes(b.zipPath),
      );
      const trimmedCustom = customDir.trim();
      await postMigration({
        action: MIGRATION_ACTIONS.stageBackups,
        ...(backups.length > 0
          ? { items: backups.map((b) => ({ name: b.name, zipPath: b.zipPath })) }
          : {}),
        ...(trimmedCustom ? { customDir: trimmedCustom } : {}),
      });
      setPickedBackups([]);
      setCustomDir("");
      await loadState();
      setNotice(t("mig.staged"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const runImport = async (ids?: string[]) => {
    if (!canImport && !(ids && ids.length > 0 && !online && targetDir.trim().length > 0 && busy === null)) {
      return;
    }
    setBusy("import");
    setError(null);
    setNotice(null);
    try {
      const data = await postMigration({
        action: MIGRATION_ACTIONS.importEprj3,
        ...(ids && ids.length > 0 ? { ids } : {}),
        targetFolderPath: targetDir.trim(),
        conflictPolicy: conflict,
        copyLegacyAgentDir: migrateAgent,
        initGit,
      });
      const next = await loadState();
      setSummary(importSummary(data, next));
      onMigrated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const dropQueue = async (ids?: string[]) => {
    setBusy("clear");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/eda/migration", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ids && ids.length > 0 ? { ids } : { clearAll: true }),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || (data && data.ok === false)) {
        throw new Error(
          (typeof data?.error === "string" && data.error) ||
            t("mig.actionFailed", { status: res.status }),
        );
      }
      setSummary(null);
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const workspaceAction = async (action: string) => {
    if (portedDirs.length === 0 || busy !== null) return;
    setBusy("workspace");
    setError(null);
    setNotice(null);
    try {
      // The daemon validates every `projectDir` holds a `.eprj3` index, so act
      // on the folders the import reported, one call per project.
      for (const projectDir of portedDirs) {
        const res = await fetch("/api/eda/workspace", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, projectDir }),
        });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || (data && data.ok === false)) {
          throw new Error(
            (typeof data?.error === "string" && data.error) ||
              t("mig.actionFailed", { status: res.status }),
          );
        }
      }
      setNotice(t("mig.workspaceDone"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const chooseDirectory = async (apply: (path: string) => void) => {
    const picked = await pickDirectory({ title: t("mig.pickDirectory") });
    if (picked) {
      apply(picked);
      return;
    }
    if (!hasDesktopBridge()) setNotice(t("mig.pickUnavailable"));
  };

  const refreshButton = (
    <button
      type="button"
      onClick={() => {
        setBusy("refresh");
        void refreshAll(true).finally(() => setBusy(null));
      }}
      disabled={busy !== null}
      title={t("mig.refresh")}
      className={cn(BTN_GHOST, "shrink-0")}
    >
      <RefreshCw size={12} className={cn(busy === "refresh" && "animate-spin")} />
      {t("mig.refresh")}
    </button>
  );

  return (
    <div
      className="modal-scrim-in glass-scrim fixed inset-0 z-[80] flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="modal-glass-in relative flex max-h-[min(92vh,880px)] w-[min(96vw,1180px)] flex-col overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={t("mig.title")}
      >
        <div
          aria-hidden="true"
          className="glass-modal pointer-events-none absolute inset-0 -z-10 rounded-2xl border"
        />

        {/* TOP BAR: run mode + daemon state + refresh */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <ArrowRightLeft size={15} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[14px] font-semibold text-fg">{t("mig.title")}</h2>
              <span
                data-testid="mig-mode-badge"
                className={cn(
                  "rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                  MODE_STYLE[env?.runMode ?? "unknown"],
                )}
              >
                {env ? t(RUN_MODE_LABEL_KEY[env.runMode]) : t("mig.mode.unknown")}
              </span>
              {env?.editorVersion && (
                <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10.5px] text-fg-muted">
                  EDA {env.editorVersion}
                </span>
              )}
              {daemonOffline && (
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning">
                  {t("mig.daemonOffline")}
                </span>
              )}
              {workspaceName && (
                <span className="max-w-[220px] truncate rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                  {workspaceName}
                </span>
              )}
            </div>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            {refreshButton}
            <button
              type="button"
              onClick={onClose}
              title={t("action.close")}
              className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {state.activeJob?.status === "running" && (
          <div className="flex shrink-0 flex-col gap-1.5 border-b border-line bg-accent/10 px-4 py-2 text-[11.5px] text-fg">
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 font-medium">
                <Loader2 size={12} className="shrink-0 animate-spin text-accent" />
                <span className="truncate">
                  {state.activeJob.kind === "export-online"
                    ? "正在批量导出云端工程"
                    : "正在批量导入为 .eprj3"}
                  {state.activeJob.currentItem ? `：${state.activeJob.currentItem}` : "…"}
                </span>
              </span>
              <span className="shrink-0 font-mono text-[11px] text-fg-muted">
                {state.activeJob.completed} / {state.activeJob.total}
              </span>
            </div>
            {state.activeJob.total > 0 && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.round((state.activeJob.completed / state.activeJob.total) * 100))}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}

        {notice && (
          <div className="expand-reveal shrink-0 border-b border-line bg-success/15 px-4 py-1.5 text-[11.5px] text-success">
            {notice}
          </div>
        )}
        {error && (
          <div className="expand-reveal shrink-0 border-b border-line bg-danger/15 px-4 py-1.5 text-[11.5px] text-danger-soft">
            {error}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {activeMergeSession ? (
            <div className="flex h-[min(70vh,640px)] flex-col">
              <EdaMergeWorkbench
                session={activeMergeSession}
                onClose={() => setMergeSessionId(null)}
                onChanged={() => {
                  void loadState();
                  onMigrated?.();
                }}
              />
            </div>
          ) : (
            <>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {/* STEP 1 — source */}
            <section className="rounded-2xl border border-line bg-panel/60 p-3">
              <header className="mb-2 flex flex-wrap items-center gap-2">
                <StepBadge step={1} label={t("mig.step1")} />
                <div className="ml-auto flex items-center gap-0.5 rounded-lg border border-line-strong/80 bg-panel p-0.5" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "online"}
                    onClick={() => setTab("online")}
                    className={cn(
                      "rounded-md px-2 py-1 text-[11.5px] transition",
                      tab === "online"
                        ? "bg-accent/15 text-accent"
                        : "text-fg-muted hover:bg-raised hover:text-fg",
                    )}
                  >
                    {t("mig.tab.online")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "backup"}
                    onClick={() => setTab("backup")}
                    className={cn(
                      "rounded-md px-2 py-1 text-[11.5px] transition",
                      tab === "backup"
                        ? "bg-accent/15 text-accent"
                        : "text-fg-muted hover:bg-raised hover:text-fg",
                    )}
                  >
                    {t("mig.tab.backup")}
                  </button>
                </div>
              </header>

              {tab === "online" ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel px-2 py-1">
                      <Search size={12} className="shrink-0 text-fg-subtle" />
                      <input
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={t("mig.searchProjects")}
                        className="min-w-0 flex-1 bg-transparent text-[11.5px] text-fg placeholder:text-fg-faint focus:outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setPickedUuids(
                          filteredProjects.length > 0 &&
                            filteredProjects.every((p) => pickedUuids.includes(p.uuid))
                            ? []
                            : filteredProjects.map((p) => p.uuid),
                        )
                      }
                      className={BTN_GHOST}
                    >
                      {t("mig.selectAll")}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPickedUuids((prev) =>
                          filteredProjects
                            .map((p) => p.uuid)
                            .filter((uuid) => !prev.includes(uuid)),
                        )
                      }
                      className={BTN_GHOST}
                    >
                      {t("mig.invert")}
                    </button>
                  </div>

                  <div className="max-h-[240px] overflow-y-auto rounded-xl border border-line/80 bg-app/40 p-1">
                    {filteredProjects.length === 0 ? (
                      <p className="px-2 py-6 text-center text-[11.5px] text-fg-faint">
                        {t("mig.noProjects")}
                      </p>
                    ) : (
                      filteredProjects.map((project) => (
                        <label
                          key={project.uuid}
                          className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[11.5px] transition hover:bg-raised/60"
                        >
                          <input
                            type="checkbox"
                            checked={pickedUuids.includes(project.uuid)}
                            onChange={() => toggleUuid(project.uuid)}
                            className="h-3.5 w-3.5 accent-accent"
                          />
                          <span className="min-w-0 flex-1 truncate text-fg-secondary">
                            {project.name}
                          </span>
                          {project.isCurrent && (
                            <span className="shrink-0 rounded bg-success/15 px-1.5 py-px text-[9.5px] text-success">
                              {t("sidebar.edaCurrent")}
                            </span>
                          )}
                          {project.team && (
                            <span className="shrink-0 rounded bg-raised px-1.5 py-px text-[9.5px] text-fg-muted">
                              {project.team}
                            </span>
                          )}
                        </label>
                      ))
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] text-fg-faint">
                      {t("mig.selectedCount", { count: pickedUuids.length })}
                    </span>
                    <button
                      type="button"
                      onClick={() => void exportOnline()}
                      disabled={!canExport}
                      className={cn(BTN_PRIMARY, "ml-auto")}
                    >
                      {busy === "export" ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <CloudDownload size={13} />
                      )}
                      {t("mig.exportOnline")}
                    </button>
                  </div>
                  {!online && (
                    <p className="flex items-start gap-1.5 rounded-lg bg-warning/12 px-2.5 py-1.5 text-[11px] text-warning">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                      {t("mig.exportBlocked")}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="max-h-[184px] overflow-y-auto rounded-xl border border-line/80 bg-app/40 p-1">
                    {(env?.onlineBackups.length ?? 0) === 0 ? (
                      <p className="px-2 py-6 text-center text-[11.5px] text-fg-faint">
                        {t("mig.noBackups")}
                      </p>
                    ) : (
                      (env?.onlineBackups ?? []).map((backup) => (
                        <label
                          key={backup.zipPath}
                          className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[11.5px] transition hover:bg-raised/60"
                        >
                          <input
                            type="checkbox"
                            checked={pickedBackups.includes(backup.zipPath)}
                            onChange={() => toggleBackup(backup.zipPath)}
                            className="h-3.5 w-3.5 accent-accent"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-fg-secondary">{backup.name}</span>
                            <span className="block truncate font-mono text-[10px] text-fg-faint">
                              {formatWhen(backup.updatedAt, locale)}
                            </span>
                          </span>
                        </label>
                      ))
                    )}
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] text-fg-faint">
                      {t("mig.customDir")}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        value={customDir}
                        onChange={(e) => setCustomDir(e.target.value)}
                        placeholder={t("mig.customDirPlaceholder")}
                        className={INPUT_CLS}
                      />
                      <button
                        type="button"
                        onClick={() => void chooseDirectory(setCustomDir)}
                        title={t("mig.pickDirectory")}
                        className={cn(BTN_GHOST, "shrink-0")}
                      >
                        <FolderOpen size={12} />
                        {t("mig.pickDirectory")}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] text-fg-faint">
                      {t("mig.backupSelected", { count: pickedBackups.length })}
                    </span>
                    <button
                      type="button"
                      onClick={() => void stageBackups()}
                      disabled={!canStage}
                      className={cn(BTN_PRIMARY, "ml-auto")}
                    >
                      {busy === "stage" ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <HardDriveDownload size={13} />
                      )}
                      {t("mig.stageBackups")}
                    </button>
                  </div>
                </div>
              )}
            </section>

            <div className="flex flex-col gap-3">
              {/* STEP 2 — staging queue */}
              <section className="flex min-h-0 flex-col rounded-2xl border border-line bg-panel/60 p-3">
                <header className="mb-2 flex flex-wrap items-center gap-2">
                  <StepBadge step={2} label={t("mig.step2")} />
                  <span className="rounded-full bg-raised px-1.5 py-px font-mono text-[10px] text-fg-muted">
                    {counts.total}
                  </span>
                  <button
                    type="button"
                    onClick={() => void dropQueue()}
                    disabled={counts.total === 0 || busy !== null}
                    title={t("mig.clearStaging")}
                    className={cn(BTN_GHOST, "ml-auto")}
                  >
                    {busy === "clear" ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Trash2 size={12} />
                    )}
                    {t("mig.clearStaging")}
                  </button>
                </header>

                {state.items.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-[11.5px] text-fg-faint">
                    {t("mig.queueEmpty")}
                  </p>
                ) : (
                  <div className="max-h-[260px] overflow-y-auto rounded-xl border border-line/80 bg-app/40 p-1">
                    {state.items.map((item) => (
                      <QueueRow
                        key={item.id}
                        item={item}
                        canRetry={!online && targetDir.trim().length > 0 && busy === null}
                        onRetry={() => void runImport([item.id])}
                        onRemove={() => void dropQueue([item.id])}
                      />
                    ))}
                  </div>
                )}
              </section>

              {/* STEP 3 — import */}
              <section className="rounded-2xl border border-line bg-panel/60 p-3">
                <header className="mb-2 flex flex-wrap items-center gap-2">
                  <StepBadge step={3} label={t("mig.step3")} />
                  {counts.staged > 0 && (
                    <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] text-accent">
                      {t("mig.stagedCount", { count: counts.staged })}
                    </span>
                  )}
                </header>

                <div className="space-y-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-fg-faint">
                      {t("mig.targetDir")}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        value={targetDir}
                        onChange={(e) => setTargetDir(e.target.value)}
                        placeholder={t("mig.targetDirPlaceholder")}
                        className={INPUT_CLS}
                      />
                      <button
                        type="button"
                        onClick={() => void chooseDirectory(setTargetDir)}
                        title={t("mig.pickDirectory")}
                        className={cn(BTN_GHOST, "shrink-0")}
                      >
                        <FolderOpen size={12} />
                        {t("mig.pickDirectory")}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] text-fg-faint">{t("mig.conflict")}</span>
                    <div className="flex items-center rounded-lg border border-line-strong/80 bg-panel p-0.5">
                      <button
                        type="button"
                        aria-pressed={conflict === "skip"}
                        onClick={() => setConflict("skip")}
                        className={cn(
                          "rounded-md px-2 py-1 text-[11.5px] transition",
                          conflict === "skip"
                            ? "bg-accent/15 text-accent"
                            : "text-fg-muted hover:bg-raised hover:text-fg",
                        )}
                      >
                        {t("mig.conflict.skip")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={conflict === "rename"}
                        onClick={() => setConflict("rename")}
                        className={cn(
                          "rounded-md px-2 py-1 text-[11.5px] transition",
                          conflict === "rename"
                            ? "bg-accent/15 text-accent"
                            : "text-fg-muted hover:bg-raised hover:text-fg",
                        )}
                      >
                        {t("mig.conflict.rename")}
                      </button>
                      <button
                        type="button"
                        data-action="mig-conflict-merge"
                        aria-pressed={conflict === "merge"}
                        onClick={() => setConflict("merge")}
                        className={cn(
                          "rounded-md px-2 py-1 text-[11.5px] transition",
                          conflict === "merge"
                            ? "bg-accent/15 text-accent"
                            : "text-fg-muted hover:bg-raised hover:text-fg",
                        )}
                      >
                        {t("mig.conflict.merge")}
                      </button>
                    </div>
                  </div>

                  <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                    <input
                      type="checkbox"
                      checked={migrateAgent}
                      onChange={(e) => setMigrateAgent(e.target.checked)}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    {t("mig.migrateAgent")}
                  </label>
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                    <input
                      type="checkbox"
                      checked={initGit}
                      onChange={(e) => setInitGit(e.target.checked)}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    {t("mig.initGit")}
                  </label>

                  {online && (
                    <div className="flex items-start gap-1.5 rounded-lg border border-warning/35 bg-warning/12 px-2.5 py-2 text-[11.5px] leading-relaxed text-warning">
                      <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                      <span>{t("mig.onlineWarning")}</span>
                    </div>
                  )}

                  <button
                    type="button"
                    data-action="mig-import"
                    onClick={() => void runImport()}
                    disabled={!canImport}
                    className={cn(BTN_PRIMARY, "w-full")}
                  >
                    {busy === "import" ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Layers size={13} />
                    )}
                    {t("mig.importAction")}
                  </button>

                  {state.mergeSessions.length > 0 && (
                    <div
                      className="rounded-xl border border-line bg-app/40 p-2.5"
                      data-testid="mig-merge-sessions"
                    >
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-fg">
                        <GitMerge size={12} className="text-accent" />
                        {t("eda.merge.sessions")}
                      </div>
                      <div className="space-y-1">
                        {state.mergeSessions.map((session) => (
                          <div
                            key={session.id}
                            className="flex items-center gap-2 text-[11px]"
                          >
                            <span className="min-w-0 flex-1 truncate text-fg-secondary">
                              {session.name}
                            </span>
                            <span className="shrink-0 rounded bg-raised px-1.5 py-px text-[9.5px] text-fg-muted">
                              {t(MERGE_SESSION_STATUS_LABEL_KEY[session.status])}
                            </span>
                            <button
                              type="button"
                              data-action="mig-open-merge"
                              data-session={session.id}
                              onClick={() => setMergeSessionId(session.id)}
                              disabled={busy !== null}
                              className="shrink-0 rounded-md border border-line-strong/80 bg-panel px-1.5 py-0.5 text-[10px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              {t("eda.merge.open")}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {summary && (
                    <div className="rounded-xl border border-line bg-app/40 p-2.5">
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-fg">
                        <Check size={12} className="text-success" />
                        {t("mig.resultTitle")}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="rounded bg-success/15 px-1.5 py-0.5 text-success">
                          {t("mig.resultImported", { count: summary.imported })}
                        </span>
                        <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning">
                          {t("mig.resultSkipped", { count: summary.skipped })}
                        </span>
                        <span className="rounded bg-danger/15 px-1.5 py-0.5 text-danger">
                          {t("mig.resultFailed", { count: summary.failed })}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void workspaceAction(WORKSPACE_ACTIONS.gitInit)}
                          disabled={portedDirs.length === 0 || busy !== null}
                          title={portedDirs[0] ?? undefined}
                          className={BTN_GHOST}
                        >
                          {busy === "workspace" ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : null}
                          {t("mig.gitInit")}
                        </button>
                        <button
                          type="button"
                          onClick={() => void workspaceAction(WORKSPACE_ACTIONS.checkpoint)}
                          disabled={portedDirs.length === 0 || busy !== null}
                          title={portedDirs[0] ?? undefined}
                          className={BTN_GHOST}
                        >
                          {t("mig.checkpoint")}
                        </button>
                        <button
                          type="button"
                          onClick={onClose}
                          className={cn(BTN_GHOST, "ml-auto")}
                        >
                          {t("mig.done")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </section>
            </div>
          </div>

          <p className="mt-3 text-[10.5px] leading-relaxed text-fg-faint">
            {t("mig.footnote")}
          </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function StepBadge({ step, label }: { step: number; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-accent/15 font-mono text-[10.5px] font-semibold text-accent">
        {step}
      </span>
      <span className="text-[12px] font-semibold text-fg">{label}</span>
    </span>
  );
}

function QueueRow({
  item,
  canRetry,
  onRetry,
  onRemove,
}: {
  item: MigrationItem;
  canRetry: boolean;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const labelKey = sourceLabelKey(item.source);
  const retryable = item.status === "failed" || item.status === "skipped";
  return (
    <div className="group/q flex items-start gap-2 rounded-lg px-2 py-1.5 transition hover:bg-raised/60">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="min-w-0 truncate text-[11.5px] font-medium text-fg-secondary">
            {item.name}
          </span>
          <span className="rounded bg-raised px-1.5 py-px text-[9.5px] text-fg-muted">
            {labelKey ? t(labelKey) : item.source}
          </span>
          <span className="font-mono text-[9.5px] text-fg-faint">{formatBytes(item.sizeBytes)}</span>
          {item.hasLegacyAgent && (
            <span className="rounded bg-accent/15 px-1.5 py-px text-[9.5px] text-accent">
              .eda-agent
            </span>
          )}
          <span
            className={cn(
              "rounded px-1.5 py-px text-[9.5px] font-medium",
              STATUS_STYLE[item.status],
            )}
          >
            {t(STATUS_LABEL_KEY[item.status])}
          </span>
        </div>
        {item.error && (
          <p className="mt-0.5 truncate text-[10px] text-danger-soft">{item.error}</p>
        )}
      </div>
      {retryable && (
        <button
          type="button"
          onClick={onRetry}
          disabled={!canRetry}
          title={t("mig.refresh")}
          className="btn-press flex shrink-0 items-center gap-1 rounded-md border border-line-strong/80 bg-panel px-1.5 py-0.5 text-[10px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
        >
          <RefreshCw size={10} />
          重试
        </button>
      )}
      <button
        type="button"
        onClick={onRemove}
        title={t("mig.removeItem")}
        className="rounded-md p-1 text-fg-faint opacity-0 transition hover:bg-raised hover:text-danger group-hover/q:opacity-100"
      >
        <Trash2 size={11} />
      </button>
    </div>
  );
}
