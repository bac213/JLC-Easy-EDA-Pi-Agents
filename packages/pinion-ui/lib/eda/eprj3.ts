/**
 * `.eprj3` project tree + EDA-aware git payloads (M2-A), pure and client-safe.
 *
 * The daemon owns the real parsing (`.esch2`/`.epcb2` readers, semantic diff
 * engine); everything here is the browser-side mirror: lenient normalizers so
 * a partially-deployed daemon can never crash the rail, plus the small pure
 * transforms the panels render (EDA tree labels, semantic change grouping,
 * unified-diff rows, YAML summary counts).
 *
 * No `next/server`, no `bun:*` — this module ships to the browser.
 */

import type { MessageKey } from "@/lib/i18n";
import {
  fileKind,
  languageForFile,
  type FilePreviewData,
} from "@/lib/file-browser";

/* ── helpers ───────────────────────────────────────────────────────── */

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

function baseNameOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf("/") + 1) || relPath;
}

function extensionOf(relPath: string): string {
  const base = baseNameOf(relPath).toLowerCase();
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i + 1);
}

/* ── project tree ──────────────────────────────────────────────────── */

/** One numbered sheet of a schematic (`1. P1`). */
export interface Eprj3Sheet {
  uuid: string;
  /** 1-based reading order inside the schematic. */
  order: number;
  title: string;
  relPath: string;
  /** False when the index references a file that is not on disk. */
  exists: boolean;
}

/** One schematic inside a board. */
export interface Eprj3Schematic {
  uuid: string;
  name: string;
  sheets: Eprj3Sheet[];
  /** Present on orphans (a schematic not bound to a board). */
  relPath?: string;
}

/** One PCB inside a board (or standalone). */
export interface Eprj3Pcb {
  uuid: string;
  title: string;
  relPath: string;
  exists: boolean;
}

/** A board: schematics + PCBs, exactly like the client's project tree. */
export interface Eprj3Board {
  uuid: string;
  title: string;
  zIndex: number;
  schematics: Eprj3Schematic[];
  pcbs: Eprj3Pcb[];
}

export type Eprj3DocKind = "plan" | "circuit" | "markdown" | "yaml";

/** A markdown / YAML document that lives next to the drawings. */
export interface Eprj3Doc {
  relPath: string;
  name: string;
  kind: Eprj3DocKind;
  size: number;
  updatedAt: string | null;
}

/** Payload of `GET /api/eda/eprj3/tree`. */
export interface Eprj3Tree {
  ok: boolean;
  isEprj3: boolean;
  projectName: string | null;
  indexRelPath: string | null;
  boards: Eprj3Board[];
  orphanSchematics: Eprj3Schematic[];
  orphanPcbs: Eprj3Pcb[];
  panels: Eprj3Pcb[];
  docs: Eprj3Doc[];
  /** Daemon or transport error, surfaced softly (the panel still renders). */
  error: string | null;
}

const DOC_KINDS: readonly Eprj3DocKind[] = ["plan", "circuit", "markdown", "yaml"];

function docKindOf(value: unknown, relPath: string): Eprj3DocKind {
  const explicit = str(value);
  if ((DOC_KINDS as readonly string[]).includes(explicit)) return explicit as Eprj3DocKind;
  const base = baseNameOf(relPath).toLowerCase();
  if (base === "plan.yaml" || base === "plan.yml") return "plan";
  if (base === "circuit.yaml" || base === "circuit.yml") return "circuit";
  const ext = extensionOf(relPath);
  return ext === "yaml" || ext === "yml" ? "yaml" : "markdown";
}

function normalizeSheets(raw: unknown): Eprj3Sheet[] {
  return arr(raw).map((item, i) => {
    const r = rec(item);
    const order = num(r.order, i + 1);
    return {
      uuid: str(r.uuid) || `${str(r.relPath) || "sheet"}:${order}`,
      order: order > 0 ? order : i + 1,
      title: str(r.title),
      relPath: str(r.relPath),
      exists: r.exists === undefined ? true : Boolean(r.exists),
    };
  });
}

function normalizeSchematics(raw: unknown): Eprj3Schematic[] {
  return arr(raw).map((item, i) => {
    const r = rec(item);
    const schematic: Eprj3Schematic = {
      uuid: str(r.uuid) || `schematic:${i}`,
      name: str(r.name) || `Schematic${i + 1}`,
      sheets: normalizeSheets(r.sheets),
    };
    if (str(r.relPath)) schematic.relPath = str(r.relPath);
    return schematic;
  });
}

function normalizePcbs(raw: unknown): Eprj3Pcb[] {
  return arr(raw).map((item, i) => {
    const r = rec(item);
    return {
      uuid: str(r.uuid) || `pcb:${i}`,
      title: str(r.title) || `PCB${i + 1}`,
      relPath: str(r.relPath),
      exists: r.exists === undefined ? true : Boolean(r.exists),
    };
  });
}

function normalizeDocs(raw: unknown): Eprj3Doc[] {
  return arr(raw)
    .map((item) => {
      const r = rec(item);
      const relPath = str(r.relPath);
      if (!relPath) return null;
      const doc: Eprj3Doc = {
        relPath,
        name: str(r.name) || baseNameOf(relPath),
        kind: docKindOf(r.kind, relPath),
        size: num(r.size, 0),
        updatedAt: str(r.updatedAt) || null,
      };
      return doc;
    })
    .filter((d): d is Eprj3Doc => d !== null)
    // Numbers first, so `T2-breath-clock` sorts before `T10-late`.
    .sort((a, b) =>
      a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: "base" }),
    );
}

export function emptyEprj3Tree(error: string | null = null): Eprj3Tree {
  return {
    ok: false,
    isEprj3: false,
    projectName: null,
    indexRelPath: null,
    boards: [],
    orphanSchematics: [],
    orphanPcbs: [],
    panels: [],
    docs: [],
    error,
  };
}

/** Lenient normalizer for the daemon's tree payload. */
export function normalizeEprj3Tree(raw: unknown): Eprj3Tree {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyEprj3Tree(str(rec(raw).error) || null);
  const boards = arr(r.boards).map((item, i) => {
    const b = rec(item);
    return {
      uuid: str(b.uuid) || `board:${i}`,
      title: str(b.title) || `Board${i + 1}`,
      zIndex: num(b.zIndex, i),
      schematics: normalizeSchematics(b.schematics),
      pcbs: normalizePcbs(b.pcbs),
    } satisfies Eprj3Board;
  });
  return {
    ok: r.ok !== false,
    isEprj3: Boolean(r.isEprj3),
    projectName: str(r.projectName) || null,
    indexRelPath: str(r.indexRelPath) || null,
    boards,
    orphanSchematics: normalizeSchematics(r.orphanSchematics),
    orphanPcbs: normalizePcbs(r.orphanPcbs),
    panels: normalizePcbs(r.panels),
    docs: normalizeDocs(r.docs),
    error: str(r.error) || null,
  };
}

/** `1. P1` — the client's sheet label (order + title). */
export function sheetLabel(sheet: Eprj3Sheet): string {
  const title = sheet.title.trim();
  if (!title) return `${sheet.order}.`;
  return `${sheet.order}. ${title}`;
}

/** Payload of `GET /api/eda/eprj3/file`. */
export interface Eprj3FilePayload {
  ok: boolean;
  relPath: string;
  /** Commit hash the content was read at; null for the worktree. */
  ref: string | null;
  exists: boolean;
  content: string | null;
  size: number;
  error: string | null;
}

export function normalizeEprj3File(raw: unknown): Eprj3FilePayload {
  const r = rec(raw);
  return {
    ok: r.ok !== false,
    relPath: str(r.relPath),
    ref: str(r.ref) || null,
    exists: r.exists === undefined ? str(r.content) !== "" : Boolean(r.exists),
    content: typeof r.content === "string" ? r.content : null,
    size: num(r.size),
    error: str(r.error) || null,
  };
}

/** Directory a document lives in (`""` for a project-root file). */
export function docDirOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash <= 0 ? "" : relPath.slice(0, slash);
}

/** Documents that share one directory, e.g. a `T1-power` module folder. */
export interface Eprj3DocGroup {
  /** Directory relative to the project root; `""` for root-level documents. */
  dir: string;
  /** Last path segment — the row label (`T1-power`). */
  label: string;
  docs: Eprj3Doc[];
}

/**
 * Bucket documents by the directory they live in, so two modules' `design.md` /
 * `circuit.yaml` never read as duplicates. Groups keep the order of the list
 * they came from (already sorted by path, numbers first), so a folder appears
 * where its first file used to sit.
 */
export function groupDocs(docs: readonly Eprj3Doc[]): Eprj3DocGroup[] {
  const buckets = new Map<string, Eprj3Doc[]>();
  for (const doc of docs) {
    const dir = docDirOf(doc.relPath);
    const bucket = buckets.get(dir);
    if (bucket) bucket.push(doc);
    else buckets.set(dir, [doc]);
  }
  return [...buckets.entries()].map(([dir, group]) => ({
    dir,
    label: dir.slice(dir.lastIndexOf("/") + 1) || dir,
    docs: group,
  }));
}

/** Short badge text for a document row: `Plan` / `Circuit` / `MD` / `YAML`. */export function docBadge(kind: Eprj3DocKind): string {
  switch (kind) {
    case "plan":
      return "Plan";
    case "circuit":
      return "Circuit";
    case "yaml":
      return "YAML";
    default:
      return "MD";
  }
}

/** Human label for a file payload's ref: the daemon says `WORKTREE`. */
export function revisionLabel(ref: string | null | undefined): string {
  return !ref || ref === "WORKTREE" ? "worktree" : ref;
}

/** True for the two files the offline viewer can render. */
export function isEdaDrawingPath(relPath: string): boolean {
  const ext = extensionOf(relPath);
  return ext === "esch2" || ext === "epcb2";
}

/** True for markdown / YAML documents. */
export function isDocPath(relPath: string): boolean {
  const ext = extensionOf(relPath);
  return ext === "md" || ext === "yaml" || ext === "yml";
}

/* ── git: changed files + semantic diff ────────────────────────────── */

export type EdaFileType = "sch" | "pcb" | "panel" | "eprj3" | "md" | "yaml" | "other";

const FILE_TYPES: readonly EdaFileType[] = ["sch", "pcb", "panel", "eprj3", "md", "yaml", "other"];

/** File type from the extension (fallback when the daemon omits it). */
export function edaFileTypeOf(relPath: string): EdaFileType {
  const ext = extensionOf(relPath);
  if (ext === "esch2") return "sch";
  if (ext === "epcb2") return "pcb";
  if (ext === "eprj3") return "eprj3";
  if (ext === "md") return "md";
  if (ext === "yaml" || ext === "yml") return "yaml";
  if (ext === "epanel" || relPath.toLowerCase().includes("panel")) return "panel";
  return "other";
}

export function edaFileTypeLabelKey(fileType: EdaFileType): MessageKey {
  switch (fileType) {
    case "sch":
      return "eda.git.type.sch";
    case "pcb":
      return "eda.git.type.pcb";
    case "panel":
      return "eda.git.type.panel";
    case "eprj3":
      return "eda.git.type.eprj3";
    case "md":
      return "eda.git.type.md";
    case "yaml":
      return "eda.git.type.yaml";
    default:
      return "eda.git.type.other";
  }
}

/** Per-file semantic counters produced by the daemon. */
export interface EdaSemanticSummary {
  added: number;
  removed: number;
  moved: number;
  modified: number;
  noiseFilteredCount: number;
}

/** One changed file in the EDA diff. */
export interface EdaGitFile {
  relPath: string;
  fileType: EdaFileType;
  gitStatus: string;
  /** Only save-round-trip metadata moved — no design change. */
  noiseOnly: boolean;
  semanticSummary: EdaSemanticSummary | null;
}

export type EdaChangeType = "added" | "removed" | "moved" | "modified" | "unchanged";
export type EdaChangeGroupId = "component" | "trace" | "net" | "copper" | "outline" | "other";

/** One semantic primitive change. */
export interface EdaSemanticChange {
  id: string;
  changeType: EdaChangeType;
  /** Raw daemon category (normalized into a group at render time). */
  category: string;
  primitiveType: string;
  designator: string | null;
  net: string | null;
  layer: string | null;
  summary: string;
  delta: string | null;
}

export interface EdaTextDiff {
  addedLines: number;
  removedLines: number;
  unified: string;
}

/** The diff of the file the user picked. */
export interface EdaFileDiff {
  relPath: string;
  kind: "eda-semantic" | "text";
  summary: {
    added: number;
    removed: number;
    moved: number;
    modified: number;
    unchanged: number;
    noiseFilteredCount: number;
    byCategory: Record<string, number>;
  };
  changes: EdaSemanticChange[];
  textDiff: EdaTextDiff | null;
}

/** Payload of `GET /api/eda/eprj3/git?kind=diff`. */
export interface Eprj3GitDiff {
  ok: boolean;
  isGit: boolean;
  baseRef: string | null;
  headRef: string | null;
  files: EdaGitFile[];
  selectedFileDiff: EdaFileDiff | null;
  error: string | null;
}

const CHANGE_TYPES: readonly EdaChangeType[] = ["added", "removed", "moved", "modified", "unchanged"];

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

export function emptyEprj3GitDiff(error: string | null = null): Eprj3GitDiff {
  return {
    ok: false,
    isGit: false,
    baseRef: null,
    headRef: null,
    files: [],
    selectedFileDiff: null,
    error,
  };
}

export function normalizeEprj3GitDiff(raw: unknown): Eprj3GitDiff {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyEprj3GitDiff(null);
  const files: EdaGitFile[] = arr(r.files).map((item) => {
    const f = rec(item);
    const relPath = str(f.relPath);
    const declared = str(f.fileType);
    const fileType = (FILE_TYPES as readonly string[]).includes(declared)
      ? (declared as EdaFileType)
      : edaFileTypeOf(relPath);
    return {
      relPath,
      fileType,
      gitStatus: str(f.gitStatus) || "M",
      noiseOnly: Boolean(f.noiseOnly),
      semanticSummary: normalizeSummary(f.semanticSummary),
    };
  });

  const rawDiff = rec(r.selectedFileDiff);
  let selectedFileDiff: EdaFileDiff | null = null;
  if (Object.keys(rawDiff).length > 0) {
    const summary = rec(rawDiff.summary);
    const byCategory: Record<string, number> = {};
    for (const [key, value] of Object.entries(rec(summary.byCategory))) {
      byCategory[key] = num(value);
    }
    const textDiff = rec(rawDiff.textDiff);
    selectedFileDiff = {
      relPath: str(rawDiff.relPath),
      kind: str(rawDiff.kind) === "text" ? "text" : "eda-semantic",
      summary: {
        added: num(summary.added),
        removed: num(summary.removed),
        moved: num(summary.moved),
        modified: num(summary.modified),
        unchanged: num(summary.unchanged),
        noiseFilteredCount: num(summary.noiseFilteredCount),
        byCategory,
      },
      changes: arr(rawDiff.changes).map((item, i) => {
        const c = rec(item);
        const changeType = str(c.changeType);
        return {
          id: str(c.id) || `change:${i}`,
          changeType: (CHANGE_TYPES as readonly string[]).includes(changeType)
            ? (changeType as EdaChangeType)
            : "modified",
          category: str(c.category),
          primitiveType: str(c.primitiveType),
          designator: str(c.designator) || null,
          net: str(c.net) || null,
          layer: str(c.layer) || null,
          summary: str(c.summary) || str(c.primitiveType) || str(c.category),
          delta: str(c.delta) || null,
        } satisfies EdaSemanticChange;
      }),
      textDiff:
        Object.keys(textDiff).length === 0
          ? null
          : {
              addedLines: num(textDiff.addedLines),
              removedLines: num(textDiff.removedLines),
              unified: str(textDiff.unified),
            },
    };
  }

  return {
    ok: r.ok !== false,
    isGit: Boolean(r.isGit),
    baseRef: str(r.baseRef) || null,
    headRef: str(r.headRef) || null,
    files,
    selectedFileDiff,
    error: str(r.error) || null,
  };
}

/** Groups in the order the client's own layers appear. */
export const EDA_CHANGE_GROUPS: ReadonlyArray<{ id: EdaChangeGroupId; labelKey: MessageKey }> = [
  { id: "component", labelKey: "eda.diff.group.component" },
  { id: "trace", labelKey: "eda.diff.group.trace" },
  { id: "net", labelKey: "eda.diff.group.net" },
  { id: "copper", labelKey: "eda.diff.group.copper" },
  { id: "outline", labelKey: "eda.diff.group.outline" },
  { id: "other", labelKey: "eda.diff.group.other" },
];

const CATEGORY_GROUPS: Record<string, EdaChangeGroupId> = {
  component: "component",
  components: "component",
  part: "component",
  parts: "component",
  device: "component",
  devices: "component",
  symbol: "component",
  symbols: "component",
  footprint: "component",
  trace: "trace",
  traces: "trace",
  track: "trace",
  tracks: "trace",
  wire: "trace",
  wires: "trace",
  segment: "trace",
  segments: "trace",
  via: "trace",
  vias: "trace",
  routing: "trace",
  net: "net",
  nets: "net",
  netlabel: "net",
  netlabels: "net",
  netclass: "net",
  copper: "copper",
  copperarea: "copper",
  copperpour: "copper",
  pour: "copper",
  polygon: "copper",
  zone: "copper",
  fill: "copper",
  outline: "outline",
  boardoutline: "outline",
  dimension: "outline",
  dimensions: "outline",
  annotation: "outline",
  annotations: "outline",
  text: "outline",
  silkscreen: "outline",
  titleblock: "outline",
  sheet: "outline",
};

/** Normalize a daemon category into one of the five design groups. */
export function changeGroupOf(category: string): EdaChangeGroupId {
  const key = category.toLowerCase().replace(/[^a-z]/g, "");
  return CATEGORY_GROUPS[key] ?? "other";
}

export interface EdaChangeGroup {
  id: EdaChangeGroupId;
  labelKey: MessageKey;
  changes: EdaSemanticChange[];
}

/**
 * Bucket semantic changes for the panel. `unchanged` entries are counted in
 * the summary only, never listed; empty groups are dropped.
 */
export function groupSemanticChanges(changes: readonly EdaSemanticChange[]): EdaChangeGroup[] {
  const buckets = new Map<EdaChangeGroupId, EdaSemanticChange[]>();
  for (const change of changes) {
    if (change.changeType === "unchanged") continue;
    const id = changeGroupOf(change.category || change.primitiveType);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(change);
    else buckets.set(id, [change]);
  }
  return EDA_CHANGE_GROUPS.map((group) => ({
    id: group.id,
    labelKey: group.labelKey,
    changes: buckets.get(group.id) ?? [],
  })).filter((group) => group.changes.length > 0);
}

/* ── git: history ──────────────────────────────────────────────────── */

export interface EdaCommitStats {
  schFiles: number;
  pcbFiles: number;
  docFiles: number;
  otherFiles: number;
}

export interface EdaCommit {
  hash: string;
  shortHash: string;
  message: string;
  author: string;
  date: string | null;
  filesChanged: number;
  hasSessionDigest: boolean;
  edaSummary: EdaCommitStats;
  files: Array<{ relPath: string; status: string }>;
}

export interface Eprj3GitHistory {
  ok: boolean;
  isGit: boolean;
  branch: string | null;
  headHash: string | null;
  dirty: boolean;
  commits: EdaCommit[];
  error: string | null;
}

export function emptyEprj3GitHistory(error: string | null = null): Eprj3GitHistory {
  return {
    ok: false,
    isGit: false,
    branch: null,
    headHash: null,
    dirty: false,
    commits: [],
    error,
  };
}

export function normalizeEprj3GitHistory(raw: unknown): Eprj3GitHistory {
  const r = rec(raw);
  if (Object.keys(r).length === 0) return emptyEprj3GitHistory(null);
  const commits: EdaCommit[] = arr(r.commits).map((item) => {
    const c = rec(item);
    const hash = str(c.hash);
    const stats = rec(c.edaSummary);
    return {
      hash,
      shortHash: str(c.shortHash) || hash.slice(0, 7),
      message: str(c.message),
      author: str(c.author),
      date: str(c.date) || null,
      filesChanged: num(c.filesChanged),
      hasSessionDigest: Boolean(c.hasSessionDigest),
      edaSummary: {
        schFiles: num(stats.schFiles),
        pcbFiles: num(stats.pcbFiles),
        docFiles: num(stats.docFiles),
        otherFiles: num(stats.otherFiles),
      },
      files: arr(c.files).map((f) => {
        const e = rec(f);
        return { relPath: str(e.relPath), status: str(e.status) || "M" };
      }),
    } satisfies EdaCommit;
  });
  return {
    ok: r.ok !== false,
    isGit: Boolean(r.isGit),
    branch: str(r.branch) || null,
    headHash: str(r.headHash) || null,
    dirty: Boolean(r.dirty),
    commits,
    error: str(r.error) || null,
  };
}

/* ── unified diff rows ─────────────────────────────────────────────── */

export type DiffRowKind = "add" | "del" | "meta" | "context";

export interface DiffRow {
  kind: DiffRowKind;
  text: string;
}

/** Split a unified diff into colored rows (tolerant, never throws). */
export function parseUnifiedDiff(unified: string): DiffRow[] {
  if (!unified) return [];
  const lines = unified.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  return lines.map((line): DiffRow => {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      return { kind: "meta", text: line };
    }
    if (line.startsWith("+")) return { kind: "add", text: line.slice(1) };
    if (line.startsWith("-")) return { kind: "del", text: line.slice(1) };
    return { kind: "context", text: line.startsWith(" ") ? line.slice(1) : line };
  });
}

/* ── YAML documents (`plan.yaml` / `circuit.yaml`) ─────────────────── */

export interface YamlDocSummary {
  kind: "plan" | "circuit";
  items: Array<{ labelKey: MessageKey; count: number }>;
}

/** Top-level keys of a YAML document with their list-item counts. */
export function yamlTopLevelCounts(content: string): Map<string, number> {
  const counts = new Map<string, number>();
  let current: string | null = null;
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) continue;
    const topLevel = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(rawLine);
    if (topLevel) {
      current = topLevel[1]!.toLowerCase();
      if (!counts.has(current)) counts.set(current, 0);
      // Inline flow lists (`components: [R1, R2]`) count their commas + 1.
      const inline = topLevel[2]!.trim();
      if (inline.startsWith("[") && inline.endsWith("]")) {
        const inner = inline.slice(1, -1).trim();
        counts.set(current, inner ? inner.split(",").length : 0);
      }
      continue;
    }
    if (current && /^\s*-\s+/.test(rawLine)) {
      counts.set(current, (counts.get(current) ?? 0) + 1);
    }
  }
  return counts;
}

const PLAN_KEYS: Array<{ key: MessageKey; names: string[] }> = [
  { key: "eda.yaml.modules", names: ["modules", "phases", "stages", "boards"] },
  { key: "eda.yaml.tasks", names: ["tasks", "steps", "items", "todos", "work"] },
];

const CIRCUIT_KEYS: Array<{ key: MessageKey; names: string[] }> = [
  { key: "eda.yaml.components", names: ["components", "parts", "bom", "devices", "symbols"] },
  { key: "eda.yaml.nets", names: ["nets", "connections", "signals"] },
];

/**
 * Structured summary bar for `plan.yaml` / `circuit.yaml`: module/task counts
 * or component counts. Tolerant by design — malformed YAML yields `null`
 * instead of throwing, and the source preview still renders.
 */
export function summarizeYamlDoc(
  fileNameOrPath: string,
  content: string,
): YamlDocSummary | null {
  const base = baseNameOf(fileNameOrPath).toLowerCase();
  const kind: "plan" | "circuit" | null = /^plan\.ya?ml$/.test(base)
    ? "plan"
    : /^circuit\.ya?ml$/.test(base)
      ? "circuit"
      : null;
  if (!kind) return null;
  if (!content.trim()) return null;
  const counts = yamlTopLevelCounts(content);
  const wanted = kind === "plan" ? PLAN_KEYS : CIRCUIT_KEYS;
  const items: YamlDocSummary["items"] = [];
  for (const entry of wanted) {
    for (const name of entry.names) {
      const count = counts.get(name);
      if (count && count > 0) {
        items.push({ labelKey: entry.key, count });
        break;
      }
    }
  }
  return items.length > 0 ? { kind, items } : null;
}

/* ── preview bridge ────────────────────────────────────────────────── */

/** A doc fetched through the daemon, shaped for `FilePreview`. */
export function docPreviewData(
  relPath: string,
  content: string,
  opts: { size?: number; mtimeMs?: number | null } = {},
): FilePreviewData {
  const name = baseNameOf(relPath);
  const kind = fileKind(name, "file");
  return {
    path: relPath,
    name,
    kind,
    language: languageForFile(name),
    mime: null,
    status: "text",
    content,
    size: opts.size ?? content.length,
    mtimeMs: opts.mtimeMs ?? null,
  };
}
