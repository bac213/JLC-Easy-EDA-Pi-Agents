/**
 * 文件级合并工作台 wire shapes (M2-B), pure and client-safe.
 *
 * The daemon owns the isolated staging copy of the incoming project; this
 * module mirrors its payloads leniently so a stopped daemon, an older build or
 * a half-written session file can never blank the workbench.
 */
import type { MessageKey } from "@/lib/i18n";
import {
  normalizeEprj3File,
  normalizeEprj3GitDiff,
  type EdaFileDiff,
  type EdaSemanticSummary,
  type Eprj3FilePayload,
} from "./eprj3";

export type MergeSessionStatus = "ready" | "applying" | "merged" | "failed" | "aborted";
export type MergeFileStatus = "only-local" | "only-incoming" | "changed" | "identical";
export type MergeChoice = "local" | "incoming";
export type MergeSide = "local" | "incoming";
export type MergeGate = "format-validate" | "structural";

const SESSION_STATUSES: readonly MergeSessionStatus[] = [
  "ready",
  "applying",
  "merged",
  "failed",
  "aborted",
];
const FILE_STATUSES: readonly MergeFileStatus[] = [
  "only-local",
  "only-incoming",
  "changed",
  "identical",
];

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number.parseFloat(str(v));
  return Number.isFinite(n) ? n : fallback;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number.parseFloat(str(v));
  return Number.isFinite(n) ? n : null;
}

function sessionStatus(v: unknown): MergeSessionStatus {
  const raw = str(v);
  return (SESSION_STATUSES as readonly string[]).includes(raw) ? (raw as MergeSessionStatus) : "ready";
}

function fileStatus(v: unknown): MergeFileStatus {
  const raw = str(v);
  return (FILE_STATUSES as readonly string[]).includes(raw) ? (raw as MergeFileStatus) : "changed";
}

function gateOf(v: unknown): MergeGate | null {
  const raw = str(v);
  return raw === "format-validate" || raw === "structural" ? raw : null;
}

function summaryOf(v: unknown): EdaSemanticSummary | null {
  const r = rec(v);
  if (Object.keys(r).length === 0) return null;
  return {
    added: num(r.added),
    removed: num(r.removed),
    moved: num(r.moved),
    modified: num(r.modified),
    noiseFilteredCount: num(r.noiseFilteredCount),
  };
}

/* ── session ───────────────────────────────────────────────────────── */

export interface MergeSession {
  id: string;
  itemId: string;
  name: string;
  source: string;
  localDir: string;
  incomingDir: string;
  createdAt: string | null;
  status: MergeSessionStatus;
  updatedAt: string | null;
  commitHash: string | null;
  applied: string[];
  gate: MergeGate | null;
  gateNote: string | null;
  lastError: string | null;
}

export function normalizeMergeSession(raw: unknown): MergeSession | null {
  const r = rec(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    itemId: str(r.itemId),
    name: str(r.name) || id,
    source: str(r.source),
    localDir: str(r.localDir),
    incomingDir: str(r.incomingDir),
    createdAt: str(r.createdAt) || null,
    status: sessionStatus(r.status),
    updatedAt: str(r.updatedAt) || null,
    commitHash: str(r.commitHash) || null,
    applied: arr(r.applied).map((item) => str(item)).filter(Boolean),
    gate: gateOf(r.gate),
    gateNote: str(r.gateNote) || null,
    lastError: str(r.lastError) || null,
  };
}

export function normalizeMergeSessions(raw: unknown): MergeSession[] {
  return arr(raw)
    .map((item) => normalizeMergeSession(item))
    .filter((item): item is MergeSession => item !== null);
}

/* ── four-state comparison ─────────────────────────────────────────── */

export interface MergeFileEntry {
  relPath: string;
  fileType: string;
  status: MergeFileStatus;
  /** Only save-round-trip metadata differs — shown as identical. */
  noiseOnly: boolean;
  localSize: number | null;
  incomingSize: number | null;
  semanticSummary: EdaSemanticSummary | null;
}

export interface MergeCounts {
  changed: number;
  onlyLocal: number;
  onlyIncoming: number;
  identical: number;
}

export interface MergeComparison {
  ok: boolean;
  sessionId: string;
  name: string;
  status: MergeSessionStatus;
  localDir: string;
  incomingDir: string;
  files: MergeFileEntry[];
  counts: MergeCounts;
  total: number;
  truncated: boolean;
  error: string | null;
}

export function emptyMergeComparison(error: string | null = null): MergeComparison {
  return {
    ok: false,
    sessionId: "",
    name: "",
    status: "ready",
    localDir: "",
    incomingDir: "",
    files: [],
    counts: { changed: 0, onlyLocal: 0, onlyIncoming: 0, identical: 0 },
    total: 0,
    truncated: false,
    error,
  };
}

export function normalizeMergeComparison(raw: unknown): MergeComparison {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyMergeComparison(null);
  const counts = rec(r.counts);
  const files: MergeFileEntry[] = arr(r.files).map((item, i) => {
    const f = rec(item);
    return {
      relPath: str(f.relPath) || "file:" + i,
      fileType: str(f.fileType) || "other",
      status: fileStatus(f.status),
      noiseOnly: Boolean(f.noiseOnly),
      localSize: numOrNull(f.localSize),
      incomingSize: numOrNull(f.incomingSize),
      semanticSummary: summaryOf(f.semanticSummary),
    };
  });
  return {
    ok: r.ok !== false,
    sessionId: str(r.sessionId),
    name: str(r.name),
    status: sessionStatus(r.status),
    localDir: str(r.localDir),
    incomingDir: str(r.incomingDir),
    files,
    counts: {
      changed: num(counts.changed),
      onlyLocal: num(counts.onlyLocal),
      onlyIncoming: num(counts.onlyIncoming),
      identical: num(counts.identical),
    },
    total: num(r.total, files.length),
    truncated: Boolean(r.truncated),
    error: str(r.error) || null,
  };
}

/* ── one file ──────────────────────────────────────────────────────── */

export interface MergeFileDiff {
  ok: boolean;
  relPath: string;
  status: MergeFileStatus;
  noiseOnly: boolean;
  localExists: boolean;
  incomingExists: boolean;
  /** Local on the left, incoming on the right. */
  fileDiff: EdaFileDiff | null;
  error: string | null;
}

export function emptyMergeFileDiff(error: string | null = null): MergeFileDiff {
  return {
    ok: false,
    relPath: "",
    status: "changed",
    noiseOnly: false,
    localExists: false,
    incomingExists: false,
    fileDiff: null,
    error,
  };
}

export function normalizeMergeFileDiff(raw: unknown): MergeFileDiff {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyMergeFileDiff(null);
  const diff = normalizeEprj3GitDiff({ selectedFileDiff: r.diff });
  return {
    ok: r.ok !== false,
    relPath: str(r.relPath),
    status: fileStatus(r.status),
    noiseOnly: Boolean(r.noiseOnly),
    localExists: Boolean(r.localExists),
    incomingExists: Boolean(r.incomingExists),
    fileDiff: diff.selectedFileDiff,
    error: str(r.error) || null,
  };
}

/** One side's file content, shaped like the project file payload. */
export function normalizeMergeFile(raw: unknown): Eprj3FilePayload {
  return normalizeEprj3File(raw);
}

/* ── apply ─────────────────────────────────────────────────────────── */

export interface MergeApplyResult {
  ok: boolean;
  session: MergeSession | null;
  applied: string[];
  commitHash: string | null;
  committed: boolean;
  gate: MergeGate | null;
  gateNote: string | null;
  indexUpdated: boolean;
  droppedEntries: number;
  syncWarning: string | null;
  error: string | null;
}

export function normalizeMergeApply(raw: unknown): MergeApplyResult {
  const r = rec(raw);
  return {
    ok: r.ok !== false,
    session: normalizeMergeSession(r.session),
    applied: arr(r.applied).map((item) => str(item)).filter(Boolean),
    commitHash: str(r.commitHash) || null,
    committed: Boolean(r.committed),
    gate: gateOf(r.gate),
    gateNote: str(r.gateNote) || null,
    indexUpdated: Boolean(r.indexUpdated),
    droppedEntries: num(r.droppedEntries),
    syncWarning: str(r.syncWarning) || null,
    error: str(r.error) || null,
  };
}

/* ── decisions ─────────────────────────────────────────────────────── */

export const MERGE_SESSION_STATUS_LABEL_KEY: Record<MergeSessionStatus, MessageKey> = {
  ready: "eda.merge.status.ready",
  applying: "eda.merge.status.applying",
  merged: "eda.merge.status.merged",
  failed: "eda.merge.status.failed",
  aborted: "eda.merge.status.aborted",
};

export const MERGE_FILE_STATUS_LABEL_KEY: Record<MergeFileStatus, MessageKey> = {
  changed: "eda.merge.file.changed",
  "only-local": "eda.merge.file.onlyLocal",
  "only-incoming": "eda.merge.file.onlyIncoming",
  identical: "eda.merge.file.identical",
};

/** Only these rows can be decided; only-local and identical files are never written. */
export function isMergeSelectable(status: MergeFileStatus): boolean {
  return status === "changed" || status === "only-incoming";
}

/** The daemon's own default: a new file comes in, a changed file stays local. */
export function defaultMergeChoice(status: MergeFileStatus): MergeChoice {
  return status === "only-incoming" ? "incoming" : "local";
}

/** Every selectable file's choice, with the defaults filled in. */
export function mergeChoicePlan(
  files: readonly MergeFileEntry[],
  picked: Readonly<Record<string, MergeChoice>> = {},
): Record<string, MergeChoice> {
  const plan: Record<string, MergeChoice> = {};
  for (const file of files) {
    if (!isMergeSelectable(file.status)) continue;
    plan[file.relPath] = picked[file.relPath] ?? defaultMergeChoice(file.status);
  }
  return plan;
}

/** Files the plan will actually write. */
export function mergeIncomingPaths(
  files: readonly MergeFileEntry[],
  picked: Readonly<Record<string, MergeChoice>> = {},
): string[] {
  const plan = mergeChoicePlan(files, picked);
  return files
    .filter((file) => plan[file.relPath] === "incoming")
    .map((file) => file.relPath);
}
