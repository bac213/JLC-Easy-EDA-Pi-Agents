/**
 * Daemon M1 environment snapshot — what the local 嘉立创 EDA (LCEDA Pro) client
 * is running as, and which half-offline `.eprj3` projects exist on disk.
 *
 * The shape mirrors `GET /api/eda/environment` in `packages/agent-daemon`
 * (`bridge/edaEnvironment.ts`). Everything is normalised defensively: the
 * daemon may be an older build, offline, or mid-write, and the UI must still
 * render a sane "unknown" state instead of throwing.
 */
import type { MessageKey } from "@/lib/i18n";
import type { EdaWorkspaceProjectsSnapshot } from "@/lib/control/types";

export type EdaRunMode = "online" | "half_offline" | "offline" | "unknown";

/** One half-offline project folder: `<dir>/<name>.eprj3` is its index file. */
export interface LocalEprj3Project {
  name: string;
  /** Real project folder — sessions of this project use it as their cwd. */
  dirPath: string;
  indexPath: string | null;
  hasGit: boolean;
  /** True when the project carries a legacy `.eda-agent/` selection memory. */
  hasAgentDir: boolean;
  hasPcb: boolean;
  hasSch: boolean;
  /** ISO timestamp of the newest source file, or null. */
  updatedAt: string | null;
}

/** Newest `.zip` of one project inside the client's online backup folder. */
export interface OnlineBackup {
  name: string;
  dirPath: string;
  zipPath: string;
  updatedAt: string | null;
}

export interface EdaEnvironmentSnapshot {
  ok: boolean;
  /** False when the Next.js proxy could not reach the daemon at all. */
  daemonOnline: boolean;
  runMode: EdaRunMode;
  runModeSource: string | null;
  editorVersion: string | null;
  dataDir: string | null;
  localEprj3Projects: LocalEprj3Project[];
  onlineBackups: OnlineBackup[];
}

/** Rendered while the daemon is unreachable — never crash the sidebar. */
export const OFFLINE_ENVIRONMENT: EdaEnvironmentSnapshot = {
  ok: true,
  daemonOnline: false,
  runMode: "unknown",
  runModeSource: null,
  editorVersion: null,
  dataDir: null,
  localEprj3Projects: [],
  onlineBackups: [],
};

export const RUN_MODE_LABEL_KEY: Record<EdaRunMode, MessageKey> = {
  online: "mig.mode.online",
  half_offline: "mig.mode.half_offline",
  offline: "mig.mode.offline",
  unknown: "mig.mode.unknown",
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function flag(value: unknown): boolean {
  return value === true;
}

/** `halfOffline` / `half-offline` / `HALF_OFFLINE` all mean the same mode. */
export function parseRunMode(raw: unknown): EdaRunMode {
  const mode = typeof raw === "string" ? raw.trim().toLowerCase().replace(/[-\s]+/g, "_") : "";
  if (mode === "halfoffline" || mode === "half_offline") return "half_offline";
  if (mode === "online" || mode === "offline") return mode;
  return "unknown";
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object")
    : [];
}

export function normalizeEnvironment(raw: unknown): EdaEnvironmentSnapshot {
  if (!raw || typeof raw !== "object") return OFFLINE_ENVIRONMENT;
  const data = raw as Record<string, unknown>;
  const localEprj3Projects: LocalEprj3Project[] = [];
  for (const item of records(data.localEprj3Projects)) {
    const dirPath = text(item.dirPath);
    if (!dirPath) continue;
    localEprj3Projects.push({
      name: text(item.name) ?? dirPath,
      dirPath,
      indexPath: text(item.indexPath),
      hasGit: flag(item.hasGit),
      hasAgentDir: flag(item.hasAgentDir),
      hasPcb: flag(item.hasPcb),
      hasSch: flag(item.hasSch),
      updatedAt: text(item.updatedAt),
    });
  }
  const onlineBackups: OnlineBackup[] = [];
  for (const item of records(data.onlineBackups)) {
    const zipPath = text(item.zipPath);
    const dirPath = text(item.dirPath);
    if (!zipPath || !dirPath) continue;
    onlineBackups.push({
      name: text(item.name) ?? dirPath,
      dirPath,
      zipPath,
      updatedAt: text(item.updatedAt),
    });
  }
  return {
    ok: data.ok !== false,
    // An explicit `daemonOnline: false` wins; otherwise a payload that arrived
    // at all proves the daemon answered.
    daemonOnline: data.daemonOnline !== false,
    runMode: parseRunMode(data.runMode),
    runModeSource: text(data.runModeSource),
    editorVersion: text(data.editorVersion),
    dataDir: text(data.dataDir),
    localEprj3Projects,
    onlineBackups,
  };
}

export function isOnlineMode(env: EdaEnvironmentSnapshot): boolean {
  return env.runMode === "online";
}

const TEAM_CATEGORIES = new Set(["personal", "my_team", "joined"]);

function teamCategory(value: unknown): "personal" | "my_team" | "joined" | undefined {
  return typeof value === "string" && TEAM_CATEGORIES.has(value)
    ? (value as "personal" | "my_team" | "joined")
    : undefined;
}

/**
 * `GET /api/eda/projects` → the cloud projects the migration wizard can export.
 * Same tolerant treatment as the environment snapshot: connected:false and an
 * empty list beat a thrown render.
 */
export function normalizeWorkspaceProjects(raw: unknown): EdaWorkspaceProjectsSnapshot {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const projects: EdaWorkspaceProjectsSnapshot["projects"] = [];
  for (const item of records(data.projects)) {
    const uuid = text(item.uuid) ?? text(item.id);
    if (!uuid) continue;
    projects.push({
      uuid,
      name: text(item.name) ?? uuid,
      shadowPath: text(item.shadowPath) ?? "",
      isCurrent: flag(item.isCurrent),
      teamCategory: teamCategory(item.teamCategory),
      teamName: text(item.teamName) ?? undefined,
      teamUuid: text(item.teamUuid) ?? undefined,
    });
  }
  return {
    connected: data.connected === true,
    workspaceName: text(data.workspaceName),
    currentProjectUuid: text(data.currentProjectUuid),
    projects,
  };
}
