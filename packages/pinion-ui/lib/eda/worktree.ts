/**
 * Worktree 选优台 wire shapes (M2-B), pure and client-safe.
 *
 * The daemon owns the isolated `worktrees/` root; everything here is the
 * browser-side mirror: lenient normalizers so a partially deployed or stopped
 * daemon can never blank the rail, plus the metric rows the score card renders.
 */
import type { MessageKey } from "@/lib/i18n";
import type { EdaSemanticSummary } from "./eprj3";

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

/* ── candidates ────────────────────────────────────────────────────── */

export interface WorktreeEntry {
  name: string;
  path: string;
  branch: string | null;
  headHash: string | null;
  shortHash: string | null;
  detached: boolean;
  dirty: boolean;
  locked: boolean;
  prunable: boolean;
  ahead: number | null;
  behind: number | null;
  createdAt: string | null;
}

export interface WorktreeList {
  ok: boolean;
  isGit: boolean;
  root: string | null;
  baseBranch: string | null;
  worktrees: WorktreeEntry[];
  error: string | null;
}

export function emptyWorktreeList(error: string | null = null): WorktreeList {
  return { ok: false, isGit: false, root: null, baseBranch: null, worktrees: [], error };
}

export function normalizeWorktreeList(raw: unknown): WorktreeList {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyWorktreeList(null);
  return {
    ok: r.ok !== false,
    isGit: Boolean(r.isGit),
    root: str(r.root) || null,
    baseBranch: str(r.baseBranch) || null,
    worktrees: arr(r.worktrees).map((item, i) => {
      const w = rec(item);
      const name = str(w.name) || `worktree:${i}`;
      return {
        name,
        path: str(w.path),
        branch: str(w.branch) || null,
        headHash: str(w.headHash) || null,
        shortHash: str(w.shortHash) || null,
        detached: Boolean(w.detached),
        dirty: Boolean(w.dirty),
        locked: Boolean(w.locked),
        prunable: Boolean(w.prunable),
        ahead: numOrNull(w.ahead),
        behind: numOrNull(w.behind),
        createdAt: str(w.createdAt) || null,
      };
    }),
    error: str(r.error) || null,
  };
}

/* ── score card ────────────────────────────────────────────────────── */

export interface EdaMetrics {
  components: number;
  nets: number;
  traces: number;
  vias: number;
  pads: number;
  copper: number;
  boardOutlines: number;
  /** 飞线（未布线）数：源文件无可识别记录时为 null，界面显示「未知」而不是 0。 */
  ratsnest: number | null;
  boardSize: { width: number; height: number } | null;
}

export function emptyMetrics(): EdaMetrics {
  return {
    components: 0,
    nets: 0,
    traces: 0,
    vias: 0,
    pads: 0,
    copper: 0,
    boardOutlines: 0,
    ratsnest: null,
    boardSize: null,
  };
}

export function normalizeMetrics(raw: unknown): EdaMetrics {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyMetrics();
  const size = rec(r.boardSize);
  return {
    components: num(r.components),
    nets: num(r.nets),
    traces: num(r.traces),
    vias: num(r.vias),
    pads: num(r.pads),
    copper: num(r.copper),
    boardOutlines: num(r.boardOutlines),
    ratsnest: numOrNull(r.ratsnest),
    boardSize:
      Object.keys(size).length === 0
        ? null
        : { width: num(size.width), height: num(size.height) },
  };
}

export interface WorktreeScoreFile {
  relPath: string;
  fileType: string;
  gitStatus: string;
  noiseOnly: boolean;
  semanticSummary: EdaSemanticSummary | null;
}

export interface WorktreeScore {
  ok: boolean;
  name: string;
  path: string;
  branch: string | null;
  baseBranch: string;
  worktree: EdaMetrics;
  base: EdaMetrics;
  delta: Record<string, number | null>;
  diff: {
    changedFiles: WorktreeScoreFile[];
    added: number;
    removed: number;
    moved: number;
    modified: number;
  };
  drawings: { worktree: number; base: number };
  drc: { available: boolean; reason: string };
  generatedAt: string | null;
  error: string | null;
}

function normalizeSummary(raw: unknown): EdaSemanticSummary | null {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return null;
  return {
    added: num(r.added),
    removed: num(r.removed),
    moved: num(r.moved),
    modified: num(r.modified),
    noiseFilteredCount: num(r.noiseFilteredCount),
  };
}

export function emptyWorktreeScore(error: string | null = null): WorktreeScore {
  return {
    ok: false,
    name: "",
    path: "",
    branch: null,
    baseBranch: "",
    worktree: emptyMetrics(),
    base: emptyMetrics(),
    delta: {},
    diff: { changedFiles: [], added: 0, removed: 0, moved: 0, modified: 0 },
    drawings: { worktree: 0, base: 0 },
    drc: { available: false, reason: "" },
    generatedAt: null,
    error,
  };
}

export function normalizeWorktreeScore(raw: unknown): WorktreeScore {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyWorktreeScore(null);
  const diff = rec(r.diff);
  const drawings = rec(r.drawings);
  const drc = rec(r.drc);
  const delta: Record<string, number | null> = {};
  for (const [key, value] of Object.entries(rec(r.delta))) delta[key] = numOrNull(value);
  return {
    ok: r.ok !== false,
    name: str(r.name),
    path: str(r.path),
    branch: str(r.branch) || null,
    baseBranch: str(r.baseBranch),
    worktree: normalizeMetrics(r.worktree),
    base: normalizeMetrics(r.base),
    delta,
    diff: {
      changedFiles: arr(diff.changedFiles).map((item) => {
        const f = rec(item);
        return {
          relPath: str(f.relPath),
          fileType: str(f.fileType) || "other",
          gitStatus: str(f.gitStatus) || "M",
          noiseOnly: Boolean(f.noiseOnly),
          semanticSummary: normalizeSummary(f.semanticSummary),
        };
      }),
      added: num(diff.added),
      removed: num(diff.removed),
      moved: num(diff.moved),
      modified: num(diff.modified),
    },
    drawings: { worktree: num(drawings.worktree), base: num(drawings.base) },
    drc: { available: Boolean(drc.available), reason: str(drc.reason) },
    generatedAt: str(r.generatedAt) || null,
    error: str(r.error) || null,
  };
}

/** Metric rows of the score card, in the order a designer reads them. */
export const WORKTREE_METRICS: ReadonlyArray<{
  key: "components" | "nets" | "traces" | "vias" | "pads" | "copper" | "boardOutlines" | "ratsnest";
  labelKey: MessageKey;
}> = [
  { key: "components", labelKey: "eda.wt.metric.components" },
  { key: "nets", labelKey: "eda.wt.metric.nets" },
  { key: "traces", labelKey: "eda.wt.metric.traces" },
  { key: "vias", labelKey: "eda.wt.metric.vias" },
  { key: "pads", labelKey: "eda.wt.metric.pads" },
  { key: "copper", labelKey: "eda.wt.metric.copper" },
  { key: "boardOutlines", labelKey: "eda.wt.metric.boardOutlines" },
  { key: "ratsnest", labelKey: "eda.wt.metric.ratsnest" },
];

/* ── merge result ──────────────────────────────────────────────────── */

export interface WorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  alreadyUpToDate: boolean;
  name: string;
  branch: string | null;
  baseBranch: string | null;
  mergeCommit: string | null;
  shortHash: string | null;
  conflicts: string[];
  message: string | null;
  summary: { added: number; removed: number; moved: number; modified: number };
  removedWorktree: boolean;
  deletedBranch: boolean;
  syncWarning: string | null;
  error: string | null;
}

export function normalizeWorktreeMerge(raw: unknown): WorktreeMergeResult {
  const r = rec(raw);
  const summary = rec(r.summary);
  return {
    ok: r.ok !== false,
    merged: Boolean(r.merged),
    alreadyUpToDate: Boolean(r.alreadyUpToDate),
    name: str(r.name),
    branch: str(r.branch) || null,
    baseBranch: str(r.baseBranch) || null,
    mergeCommit: str(r.mergeCommit) || null,
    shortHash: str(r.shortHash) || null,
    conflicts: arr(r.conflicts).map((item) => str(item)).filter(Boolean),
    message: str(r.message) || null,
    summary: {
      added: num(summary.added),
      removed: num(summary.removed),
      moved: num(summary.moved),
      modified: num(summary.modified),
    },
    removedWorktree: Boolean(r.removedWorktree),
    deletedBranch: Boolean(r.deletedBranch),
    syncWarning: str(r.syncWarning) || null,
    error: str(r.error) || null,
  };
}
