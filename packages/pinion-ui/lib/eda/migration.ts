/**
 * Migration workbench contract (M1): 全在线 → 半离线 `.eprj3`.
 *
 * The Next.js routes under `app/api/eda/{migration,workspace,environment}` are
 * thin proxies over `agent-daemon`, so this module owns the wire shape both
 * sides agree on:
 *
 *   GET    /api/eda/migration            → migration state
 *   POST   /api/eda/migration            → { action: "export-online"   | "stage-backups" | "import-eprj3", … }
 *   DELETE /api/eda/migration            → drop the staging folder
 *   POST   /api/eda/workspace            → { action: "git-init" | "checkpoint", … }
 *
 * Payloads (forwarded to the daemon verbatim):
 *   export-online  { projects: Array<{ uuid, name, teamName?, shadowPath? }> }
 *   stage-backups  { items?: Array<{ name, zipPath }>, customDir?: string }
 *   import-eprj3   { targetFolderPath, conflictPolicy: "skip" | "rename" | "merge", copyLegacyAgentDir, initGit }
 *   git-init       { projectDir, commitMessage? }
 *   checkpoint     { projectDir, message?, includeSessionDigest? }
 *
 * Everything read back is normalised: an older daemon (or a partially written
 * manifest) must never blank the modal or throw mid-render.
 */
import type { MessageKey } from "@/lib/i18n";
import { normalizeMergeSessions, type MergeSession } from "./merge";

export type MigrationItemStatus = "staged" | "imported" | "skipped" | "failed";
export type ConflictPolicy = "skip" | "rename" | "merge";

export interface MigrationItem {
  id: string;
  name: string;
  /** Raw source tag from the daemon, e.g. `online-export` / `backup`. */
  source: string;
  sizeBytes: number | null;
  /** True when the project still has a legacy `.eda-agent/` to carry over. */
  hasLegacyAgent: boolean;
  status: MigrationItemStatus;
  /** Why an item was skipped or failed. */
  error: string | null;
  targetPath: string | null;
}

export interface MigrationActiveJob {
  id: string;
  kind: "export-online" | "import-eprj3";
  status: "running" | "completed" | "failed";
  total: number;
  completed: number;
  currentItem: string | null;
}

export interface MigrationState {
  ok: boolean;
  daemonOnline: boolean;
  stagingDir: string | null;
  /** Where `import-eprj3` puts new folders by default. */
  targetDefaultDir: string | null;
  items: MigrationItem[];
  /** File-level merge sessions created by a conflicting import. */
  mergeSessions: MergeSession[];
  activeJob: MigrationActiveJob | null;
  updatedAt: string | null;
}

export const EMPTY_MIGRATION_STATE: MigrationState = {
  ok: true,
  daemonOnline: false,
  stagingDir: null,
  targetDefaultDir: null,
  items: [],
  mergeSessions: [],
  activeJob: null,
  updatedAt: null,
};

export const MIGRATION_ACTIONS = {
  exportOnline: "export-online",
  stageBackups: "stage-backups",
  importEprj3: "import-eprj3",
} as const;

export const WORKSPACE_ACTIONS = {
  gitInit: "git-init",
  checkpoint: "checkpoint",
} as const;

export const STATUS_LABEL_KEY: Record<MigrationItemStatus, MessageKey> = {
  staged: "mig.status.staged",
  imported: "mig.status.imported",
  skipped: "mig.status.skipped",
  failed: "mig.status.failed",
};

export const SOURCE_LABEL_KEY: Record<string, MessageKey> = {
  "online-export": "mig.source.online",
  online: "mig.source.online",
  "online-backup": "mig.source.backup",
  "backup-import": "mig.source.backup",
  backup: "mig.source.backup",
  "local-epro2": "mig.source.custom",
  custom: "mig.source.custom",
  manual: "mig.source.custom",
};

/** Human label for a manifest item's source tag; unknown tags stay verbatim. */
export function sourceLabelKey(source: string): MessageKey | null {
  return SOURCE_LABEL_KEY[source.trim().toLowerCase()] ?? null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function status(value: unknown): MigrationItemStatus {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return raw === "imported" || raw === "skipped" || raw === "failed" ? raw : "staged";
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object")
    : [];
}

/** `1.2 MB` style sizes; `—` when the daemon did not report one. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function normalizeItem(raw: Record<string, unknown>, index: number): MigrationItem | null {
  const name = text(raw.name) ?? text(raw.projectName) ?? text(raw.project);
  if (!name) return null;
  const source =
    text(raw.sourceType) ??
    text(raw.source) ??
    text(raw.sourceLabel) ??
    text(raw.origin) ??
    text(raw.kind) ??
    "backup";
  return {
    id: text(raw.id) ?? text(raw.uuid) ?? `${source}:${name}:${index}`,
    name,
    source,
    sizeBytes:
      number(raw.fileSize) ?? number(raw.sizeBytes) ?? number(raw.size) ?? number(raw.bytes) ?? null,
    hasLegacyAgent:
      raw.hasLegacyAgentDir === true ||
      raw.hasLegacyAgent === true ||
      raw.hasAgentDir === true ||
      raw.hasLegacyAssets === true ||
      raw.hasEdaAgent === true,
    status: status(raw.status),
    error: text(raw.lastError) ?? text(raw.error) ?? text(raw.reason) ?? null,
    targetPath: text(raw.importedDirPath) ?? text(raw.targetPath) ?? text(raw.dirPath) ?? null,
  };
}

export function normalizeMigrationState(raw: unknown): MigrationState {
  if (!raw || typeof raw !== "object") return EMPTY_MIGRATION_STATE;
  const data = raw as Record<string, unknown>;
  const manifestObj =
    data.manifest && typeof data.manifest === "object" && !Array.isArray(data.manifest)
      ? (data.manifest as Record<string, unknown>)
      : {};
  const rawItems = Array.isArray(data.manifest)
    ? data.manifest
    : (manifestObj.items ?? data.items);
  const items: MigrationItem[] = [];
  for (const [index, entry] of records(rawItems).entries()) {
    const item = normalizeItem(entry, index);
    if (item) items.push(item);
  }
  const rawJob =
    data.activeJob && typeof data.activeJob === "object" && !Array.isArray(data.activeJob)
      ? (data.activeJob as Record<string, unknown>)
      : null;
  const activeJob: MigrationActiveJob | null =
    rawJob &&
    (rawJob.kind === "export-online" || rawJob.kind === "import-eprj3") &&
    (rawJob.status === "running" || rawJob.status === "completed" || rawJob.status === "failed")
      ? {
          id: text(rawJob.id) ?? "job",
          kind: rawJob.kind,
          status: rawJob.status,
          total: number(rawJob.total) ?? 0,
          completed: number(rawJob.completed) ?? 0,
          currentItem: text(rawJob.currentItem),
        }
      : null;
  return {
    ok: data.ok !== false,
    daemonOnline: data.daemonOnline !== false,
    stagingDir: text(manifestObj.stagingDir) ?? text(data.stagingDir),
    targetDefaultDir:
      text(manifestObj.targetDefaultDir) ??
      text(data.targetDefaultDir) ??
      text(data.defaultTargetDir),
    items,
    mergeSessions: normalizeMergeSessions(data.mergeSessions ?? manifestObj.mergeSessions),
    activeJob,
    updatedAt: text(manifestObj.updatedAt) ?? text(data.updatedAt),
  };
}

export interface MigrationCounts {
  staged: number;
  imported: number;
  skipped: number;
  failed: number;
  total: number;
}

export function migrationCounts(items: readonly MigrationItem[]): MigrationCounts {
  const counts: MigrationCounts = { staged: 0, imported: 0, skipped: 0, failed: 0, total: items.length };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

export interface ImportSummary {
  imported: number;
  skipped: number;
  failed: number;
}

/** Import statistics from the daemon response, falling back to the manifest. */
export function importSummary(raw: unknown, state: MigrationState): ImportSummary {
  const counts = migrationCounts(state.items);
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const pick = (key: string, fallback: number): number => {
    const value = data[key] ?? (data.summary as Record<string, unknown> | undefined)?.[key];
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };
  return {
    imported: pick("succeeded", pick("imported", counts.imported)),
    skipped: pick("skipped", counts.skipped),
    failed: pick("failed", counts.failed),
  };
}

/** Folders the import actually created — `git-init` / `checkpoint` targets. */
export function importedDirs(items: readonly MigrationItem[]): string[] {
  const dirs = new Set<string>();
  for (const item of items) {
    if (item.status === "imported" && item.targetPath) dirs.add(item.targetPath);
  }
  return [...dirs];
}
