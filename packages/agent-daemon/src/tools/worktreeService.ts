import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getProjectSemanticDiff, readProjectFileAtRef } from './eprj3GitService.js';
import { parseEdaSourceRecords, readEprj3Tree } from './eprj3SemanticService.js';
import { resolveWorktreesRoot, withProjectGit } from './eprj3WorkspaceService.js';

const exec = promisify(execFile);

const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' } as NodeJS.ProcessEnv;
for (const key of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
]) delete gitEnv[key];

const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const DRAWING_RE = /^sch\/.*\.esch2$|^pcb\/.*\.epcb2$|^panel\/.*\.epan2$/i;

/* ── small helpers ─────────────────────────────────────────────────── */

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: dir, env: gitEnv, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function gitOptional(dir: string, ...args: string[]): Promise<string | null> {
  try {
    return (await git(dir, ...args)).trim() || null;
  } catch {
    return null;
  }
}

function validateRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /[^A-Za-z0-9._/~^-]/.test(ref)) {
    throw new TypeError('无效的 Git ref');
  }
}

async function exists(target: string): Promise<boolean> {
  return Boolean(await fs.lstat(target).catch(() => null));
}

async function repoInfo(projectDir: string): Promise<{ isGit: boolean; branch: string | null; headHash: string | null }> {
  if (!await exists(path.join(projectDir, '.git'))) return { isGit: false, branch: null, headHash: null };
  const inside = await gitOptional(projectDir, 'rev-parse', '--is-inside-work-tree', '--show-prefix');
  if (!inside) return { isGit: false, branch: null, headHash: null };
  const [isWorkTree, prefix] = inside.split(/\r?\n/);
  if (isWorkTree !== 'true' || (prefix ?? '').trim() !== '') return { isGit: false, branch: null, headHash: null };
  return {
    isGit: true,
    branch: await gitOptional(projectDir, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    headHash: await gitOptional(projectDir, 'rev-parse', '--verify', '--quiet', 'HEAD'),
  };
}

type PorcelainEntry = {
  path: string;
  headHash: string | null;
  branch: string | null;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
};

async function parseWorktreeList(projectDir: string): Promise<PorcelainEntry[]> {
  const text = await git(projectDir, 'worktree', 'list', '--porcelain');
  const entries: PorcelainEntry[] = [];
  let current: PorcelainEntry | null = null;
  const flush = () => {
    if (current) entries.push(current);
    current = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      current = {
        path: path.resolve(line.slice('worktree '.length).trim()),
        headHash: null, branch: null, detached: false, locked: false, prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.headHash = line.slice(5).trim() || null;
    else if (line.startsWith('branch ')) current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '') || null;
    else if (line === 'detached') current.detached = true;
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
  }
  flush();
  return entries;
}

/* ── public shapes ─────────────────────────────────────────────────── */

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

export interface EdaMetrics {
  components: number;
  nets: number;
  traces: number;
  vias: number;
  pads: number;
  copper: number;
  boardOutlines: number;
  /** 飞线（未布线）数：源文件里没有可识别的记录类型时为 null，而不是 0。 */
  ratsnest: number | null;
  /** 板框外接尺寸（源文件单位），无法识别时为 null。 */
  boardSize: { width: number; height: number } | null;
}

export interface WorktreeScore {
  name: string;
  path: string;
  branch: string | null;
  baseBranch: string;
  worktree: EdaMetrics;
  base: EdaMetrics;
  delta: Partial<Record<keyof EdaMetrics, number | null>>;
  diff: {
    changedFiles: Array<{
      relPath: string;
      fileType: string;
      gitStatus: string;
      noiseOnly: boolean;
      semanticSummary: { added: number; removed: number; moved: number; modified: number; noiseFilteredCount: number } | null;
    }>;
    added: number;
    removed: number;
    moved: number;
    modified: number;
  };
  drawings: { worktree: number; base: number };
  drc: { available: false; reason: string };
  generatedAt: string;
}

/* ── metrics ───────────────────────────────────────────────────────── */

const TRACE_TYPES = new Set(['WIRE', 'LINE', 'TRACK', 'ARC', 'BUS']);
const COPPER_TYPES = new Set(['POUR', 'FILL', 'REGION']);
const NET_TYPES = new Set(['NET', 'NETLABEL', 'PORT', 'PAD_NET']);
const RATSNEST_RE = /RATSNEST|FLYLINE|AIRWIRE|UNROUTED/i;
const COORD_KEY_RE = /^(x|y|centerX|centerY|startX|startY|endX|endY|pointX|pointY)$/;

type MetricsAccumulator = {
  components: number;
  traces: number;
  vias: number;
  pads: number;
  copper: number;
  boardOutlines: number;
  ratsnest: number;
  ratsnestSeen: boolean;
  nets: Set<string>;
  box: { minX: number; minY: number; maxX: number; maxY: number } | null;
};

export function createMetricsAccumulator(): MetricsAccumulator {
  return {
    components: 0, traces: 0, vias: 0, pads: 0, copper: 0, boardOutlines: 0,
    ratsnest: 0, ratsnestSeen: false, nets: new Set<string>(), box: null,
  };
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function collectCoords(value: unknown, box: { minX: number; minY: number; maxX: number; maxY: number }): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCoords(item, box);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (COORD_KEY_RE.test(key) && typeof item === 'number' && Number.isFinite(item)) {
      if (key.endsWith('X') || key === 'x') {
        box.minX = Math.min(box.minX, item);
        box.maxX = Math.max(box.maxX, item);
      } else {
        box.minY = Math.min(box.minY, item);
        box.maxY = Math.max(box.maxY, item);
      }
    } else if (typeof item === 'object') {
      collectCoords(item, box);
    }
  }
}

/** Fold one drawing's records into an accumulator. */
export function addMetrics(acc: MetricsAccumulator, fileText: string): void {
  for (const doc of parseEdaSourceRecords(fileText)) {
    for (const record of doc.records) {
      const type = record.type;
      if (type === 'COMPONENT') acc.components++;
      else if (TRACE_TYPES.has(type)) acc.traces++;
      else if (type === 'VIA') acc.vias++;
      else if (type === 'PAD') acc.pads++;
      else if (COPPER_TYPES.has(type)) acc.copper++;
      else if (type === 'BOARD_OUTLINE') {
        acc.boardOutlines++;
        const box = acc.box ?? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
        collectCoords(record.inner, box);
        collectCoords(record.outer, box);
        acc.box = box;
      }
      if (RATSNEST_RE.test(type)) {
        acc.ratsnestSeen = true;
        acc.ratsnest++;
      }
      const net = text(record.inner.netName) ?? text(record.inner.net) ?? text(record.inner.padNet)
        ?? text(record.outer.netName) ?? text(record.outer.net);
      if (net) acc.nets.add(net);
      else if (NET_TYPES.has(type)) {
        const name = text(record.inner.name) ?? text(record.inner.label) ?? text(record.inner.text);
        if (name) acc.nets.add(name);
      }
    }
  }
}

export function finishMetrics(acc: MetricsAccumulator): EdaMetrics {
  const box = acc.box;
  const sized = Boolean(box && Number.isFinite(box.minX) && Number.isFinite(box.minY)
    && box.maxX > box.minX && box.maxY > box.minY);
  return {
    components: acc.components,
    nets: acc.nets.size,
    traces: acc.traces,
    vias: acc.vias,
    pads: acc.pads,
    copper: acc.copper,
    boardOutlines: acc.boardOutlines,
    ratsnest: acc.ratsnestSeen ? acc.ratsnest : null,
    boardSize: sized && box
      ? { width: Number((box.maxX - box.minX).toPrecision(12)), height: Number((box.maxY - box.minY).toPrecision(12)) }
      : null,
  };
}

/** Metrics of a single drawing file (handy for tests and one-off checks). */
export function collectEdaMetrics(fileText: string): EdaMetrics {
  const acc = createMetricsAccumulator();
  addMetrics(acc, fileText);
  return finishMetrics(acc);
}

/* ── worktree management ───────────────────────────────────────────── */

/** ASCII slug for a worktree directory; non-ASCII names get a short random suffix. */
export function worktreeSlug(name: string): string {
  const trimmed = name.trim();
  if (SAFE_SLUG.test(trimmed)) return trimmed;
  const ascii = trimmed.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-._]+/, '').replace(/[-._]+$/, '').slice(0, 40);
  const suffix = randomUUID().replace(/-/g, '').slice(0, 4);
  return (ascii || 'cand') + '-' + suffix;
}

async function aheadBehind(projectDir: string, baseBranch: string | null, branch: string | null) {
  if (!baseBranch || !branch) return { ahead: null, behind: null };
  const raw = await gitOptional(projectDir, 'rev-list', '--left-right', '--count', baseBranch + '...' + branch);
  if (!raw) return { ahead: null, behind: null };
  const [behind, ahead] = raw.split(/\s+/).map(Number);
  return {
    ahead: Number.isFinite(ahead) ? ahead : null,
    behind: Number.isFinite(behind) ? behind : null,
  };
}

async function describe(projectDir: string, baseBranch: string | null, entry: PorcelainEntry): Promise<WorktreeEntry> {
  const status = await gitOptional(entry.path, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const stat = await fs.stat(entry.path).catch(() => null);
  const counts = await aheadBehind(projectDir, baseBranch, entry.branch);
  return {
    name: path.basename(entry.path),
    path: entry.path,
    branch: entry.branch,
    headHash: entry.headHash,
    shortHash: entry.headHash ? entry.headHash.slice(0, 7) : null,
    detached: entry.detached,
    dirty: Boolean(status && status.length > 0),
    locked: entry.locked,
    prunable: entry.prunable,
    ahead: counts.ahead,
    behind: counts.behind,
    createdAt: stat ? stat.birthtime.toISOString() : null,
  };
}

/** List the candidate worktrees that live under this project's isolated root. */
export async function listWorktrees(piAgentDir: string, projectDir: string) {
  const root = resolveWorktreesRoot(piAgentDir, projectDir);
  const repo = await repoInfo(projectDir);
  if (!repo.isGit) return { isGit: false, root, baseBranch: null, worktrees: [] as WorktreeEntry[] };
  const entries = (await parseWorktreeList(projectDir)).filter(entry => isInside(root, entry.path));
  const worktrees: WorktreeEntry[] = [];
  for (const entry of entries) worktrees.push(await describe(projectDir, repo.branch, entry));
  return { isGit: true, root, baseBranch: repo.branch, worktrees };
}

/**
 * Resolve one worktree directory. The name must be a safe slug and the
 * directory must be registered by git worktree list under this project's
 * isolated root; that whitelist is what keeps arbitrary paths unreadable.
 */
export async function resolveWorktreeDir(piAgentDir: string, projectDir: string, name: string) {
  if (typeof name !== 'string' || !SAFE_SLUG.test(name)) throw new TypeError('worktree 名称不合法');
  const root = resolveWorktreesRoot(piAgentDir, projectDir);
  const candidate = path.join(root, name);
  if (!isInside(root, candidate)) throw new TypeError('worktree 路径越界');
  const repo = await repoInfo(projectDir);
  if (!repo.isGit) throw new TypeError('该工程尚未初始化 Git 仓库');
  const entries = await parseWorktreeList(projectDir);
  const match = entries.find(entry => pathKey(entry.path) === pathKey(candidate));
  if (!match) throw new TypeError('未找到 worktree：' + name);
  const realRoot = await fs.realpath(root).catch(() => root);
  const real = await fs.realpath(match.path).catch(() => null);
  if (!real || !isInside(realRoot, real)) throw new TypeError('worktree 路径越界');
  return { name, path: real, branch: match.branch, headHash: match.headHash, baseBranch: repo.branch };
}

export async function createWorktree(
  piAgentDir: string,
  projectDir: string,
  options: { name: string; baseRef?: string },
) {
  return withProjectGit(projectDir, async () => {
    const repo = await repoInfo(projectDir);
    if (!repo.isGit) throw new TypeError('该工程尚未初始化 Git 仓库，请先在「提交记录」中初始化');
    const slug = worktreeSlug(options.name);
    const root = resolveWorktreesRoot(piAgentDir, projectDir);
    const dir = path.join(root, slug);
    if (!isInside(root, dir)) throw new TypeError('worktree 路径越界');
    if (await exists(dir)) throw new TypeError('worktree 目录已存在：' + slug);
    const branch = 'wt/' + slug;
    if (await gitOptional(projectDir, 'rev-parse', '--verify', '--quiet', branch + '^{commit}')) {
      throw new TypeError('分支已存在：' + branch);
    }
    const baseRef = options.baseRef?.trim() || 'HEAD';
    validateRef(baseRef);
    await fs.mkdir(root, { recursive: true });
    try {
      await git(projectDir, 'worktree', 'add', '-b', branch, dir, baseRef);
    } catch (error) {
      throw new TypeError('创建 worktree 失败：' + errorMessage(error));
    }
    const entry = (await parseWorktreeList(projectDir)).find(item => pathKey(item.path) === pathKey(dir));
    return { created: true, worktree: entry ? await describe(projectDir, repo.branch, entry) : null };
  });
}

export async function removeWorktree(
  piAgentDir: string,
  projectDir: string,
  options: { name: string; force?: boolean },
) {
  return withProjectGit(projectDir, async () => {
    const entry = await resolveWorktreeDir(piAgentDir, projectDir, options.name);
    try {
      await git(projectDir, 'worktree', 'remove', ...(options.force ? ['--force'] : []), entry.path);
    } catch (error) {
      const message = errorMessage(error);
      if (/modified or untracked|contains modified/i.test(message)) {
        throw new TypeError('该 worktree 有未提交改动，请先提交或使用强制删除');
      }
      throw new Error('删除 worktree 失败：' + message);
    }
    await git(projectDir, 'worktree', 'prune');
    return { removed: true, name: entry.name, branch: entry.branch };
  });
}

function summarizeDiff(files: Array<{ semanticSummary: { added: number; removed: number; moved: number; modified: number } | null }>) {
  const summary = { added: 0, removed: 0, moved: 0, modified: 0 };
  for (const file of files) {
    if (!file.semanticSummary) continue;
    summary.added += file.semanticSummary.added;
    summary.removed += file.semanticSummary.removed;
    summary.moved += file.semanticSummary.moved;
    summary.modified += file.semanticSummary.modified;
  }
  return summary;
}

export async function mergeWorktree(
  piAgentDir: string,
  projectDir: string,
  options: { name: string; deleteAfterMerge?: boolean },
) {
  return withProjectGit(projectDir, async () => {
    const repo = await repoInfo(projectDir);
    if (!repo.isGit || !repo.branch) throw new TypeError('该工程尚未初始化 Git 仓库或处于分离 HEAD，无法合并');
    const entry = await resolveWorktreeDir(piAgentDir, projectDir, options.name);
    if (!entry.branch) throw new TypeError('该 worktree 处于分离 HEAD，无法按分支合并');
    const dirty = await gitOptional(projectDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    if (dirty) throw new TypeError('主工程工作区有未提交改动，请先打检查点再合并');
    const before = (await git(projectDir, 'rev-parse', 'HEAD')).trim();

    try {
      await git(projectDir, 'merge', '--no-ff', '-m', 'merge: 选优合并 ' + entry.name, entry.branch);
    } catch (error) {
      const conflicts = (await gitOptional(projectDir, 'diff', '--name-only', '--diff-filter=U')) ?? '';
      const files = conflicts.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      await git(projectDir, 'merge', '--abort').catch(() => {});
      const leftovers = (await gitOptional(projectDir, 'diff', '--name-only', '--diff-filter=U')) ?? '';
      if (leftovers.trim()) throw new Error('合并失败且无法自动回滚，请在主工程中手动处理冲突');
      return {
        merged: false as const,
        name: entry.name,
        branch: entry.branch,
        baseBranch: repo.branch,
        conflicts: files,
        message: files.length
          ? '合并冲突，已回滚主分支（' + files.length + ' 个文件）'
          : '合并失败，已回滚主分支：' + errorMessage(error),
      };
    }

    const mergeCommit = (await git(projectDir, 'rev-parse', 'HEAD')).trim();
    const alreadyUpToDate = mergeCommit === before;
    const diff = alreadyUpToDate
      ? null
      : await getProjectSemanticDiff(projectDir, { baseRef: mergeCommit + '^1', headRef: mergeCommit });

    let removedWorktree = false;
    let deletedBranch = false;
    if (options.deleteAfterMerge) {
      try {
        await git(projectDir, 'worktree', 'remove', entry.path);
        removedWorktree = true;
      } catch {
        /* keep the worktree when it still has uncommitted work */
      }
      if (removedWorktree) {
        try {
          await git(projectDir, 'branch', '-d', entry.branch);
          deletedBranch = true;
        } catch {
          /* branch is kept when it is not fully merged */
        }
      }
    }

    return {
      merged: true as const,
      alreadyUpToDate,
      name: entry.name,
      branch: entry.branch,
      baseBranch: repo.branch,
      mergeCommit,
      shortHash: mergeCommit.slice(0, 7),
      conflicts: [] as string[],
      files: diff?.files ?? [],
      summary: summarizeDiff(diff?.files ?? []),
      removedWorktree,
      deletedBranch,
    };
  });
}

/* ── quantified score card ─────────────────────────────────────────── */

function drawingRelPaths(tree: Awaited<ReturnType<typeof readEprj3Tree>>): string[] {
  const sheets = [
    ...tree.boards.flatMap(board => board.schematics.flatMap(schematic => schematic.sheets)),
    ...tree.orphanSchematics.flatMap(schematic => schematic.sheets),
  ];
  const drawings = [...sheets, ...tree.boards.flatMap(board => board.pcbs), ...tree.orphanPcbs, ...tree.panels];
  const seen = new Set<string>();
  for (const drawing of drawings) {
    if (!drawing.exists || !DRAWING_RE.test(drawing.relPath)) continue;
    seen.add(drawing.relPath);
  }
  return [...seen].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

function deltaOf(worktree: EdaMetrics, base: EdaMetrics): WorktreeScore['delta'] {
  const keys: Array<'components' | 'nets' | 'traces' | 'vias' | 'pads' | 'copper' | 'boardOutlines'> =
    ['components', 'nets', 'traces', 'vias', 'pads', 'copper', 'boardOutlines'];
  const delta: WorktreeScore['delta'] = {};
  for (const key of keys) delta[key] = worktree[key] - base[key];
  delta.ratsnest = worktree.ratsnest === null || base.ratsnest === null ? null : worktree.ratsnest - base.ratsnest;
  return delta;
}

/**
 * Quantified comparison of one worktree against the main branch.
 *
 * The baseline metrics never need the EDA client: they are parsed straight
 * from the drawing files. DRC is deliberately reported as unavailable until a
 * headless session is proven not to disturb the user's editor window.
 */
export async function scoreWorktree(piAgentDir: string, projectDir: string, options: { name: string }) {
  const entry = await resolveWorktreeDir(piAgentDir, projectDir, options.name);
  if (!entry.baseBranch) throw new TypeError('该工程尚未初始化 Git 仓库，无法计算选优指标');
  const baseBranch = entry.baseBranch;

  const tree = await readEprj3Tree(entry.path);
  const worktreeFiles = drawingRelPaths(tree);
  const worktreeAcc = createMetricsAccumulator();
  for (const relPath of worktreeFiles) {
    const file = await readProjectFileAtRef(entry.path, relPath);
    if (file.exists && file.content) addMetrics(worktreeAcc, file.content);
  }

  const baseFiles = (await git(projectDir, 'ls-tree', '-r', '--name-only', '-z', baseBranch, '--'))
    .split('\0').map(item => item.trim()).filter(item => DRAWING_RE.test(item));
  const baseAcc = createMetricsAccumulator();
  for (const relPath of baseFiles) {
    const file = await readProjectFileAtRef(projectDir, relPath, baseBranch);
    if (file.exists && file.content) addMetrics(baseAcc, file.content);
  }

  const diff = await getProjectSemanticDiff(entry.path, { baseRef: baseBranch });
  const worktree = finishMetrics(worktreeAcc);
  const base = finishMetrics(baseAcc);

  const score: WorktreeScore = {
    name: entry.name,
    path: entry.path,
    branch: entry.branch,
    baseBranch,
    worktree,
    base,
    delta: deltaOf(worktree, base),
    diff: {
      changedFiles: diff.files.map(file => ({
        relPath: file.relPath,
        fileType: file.fileType,
        gitStatus: file.gitStatus,
        noiseOnly: file.noiseOnly,
        semanticSummary: file.semanticSummary,
      })),
      ...summarizeDiff(diff.files),
    },
    drawings: { worktree: worktreeFiles.length, base: baseFiles.length },
    drc: {
      available: false,
      reason: '未接入无头 DRC：需先确认无头会话不会干扰已打开的客户端窗口。可在客户端打开该 worktree 后手动跑 DRC。',
    },
    generatedAt: new Date().toISOString(),
  };
  return score;
}
