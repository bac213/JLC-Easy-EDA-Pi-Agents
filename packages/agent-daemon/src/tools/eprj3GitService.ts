import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { computeEdaFileDiff, type EdaFileDiffResult } from './eprj3SemanticService.js';

const exec = promisify(execFile);
const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' } as NodeJS.ProcessEnv;
for (const key of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
]) delete gitEnv[key];

async function git(projectDir: string, ...args: string[]): Promise<Buffer> {
  const { stdout } = await exec('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: projectDir, env: gitEnv, windowsHide: true, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

async function gitText(projectDir: string, ...args: string[]): Promise<string> {
  return (await git(projectDir, ...args)).toString('utf8');
}

function gitExit(error: unknown, code: number): boolean {
  return (error as { code?: number }).code === code;
}

function missingFile(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}

async function isProjectRepository(projectDir: string): Promise<boolean> {
  // EDA projects have their own repository, including worktrees with a .git file.
  if (!await fs.lstat(path.join(projectDir, '.git')).catch(error => {
    if (missingFile(error)) return null;
    throw error;
  })) return false;
  try {
    const [inside, prefix] = (await gitText(projectDir, 'rev-parse', '--is-inside-work-tree', '--show-prefix')).split(/\r?\n/);
    return inside === 'true' && prefix === '';
  } catch (error) {
    if (gitExit(error, 128)) return false;
    throw error;
  }
}

function validateRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /[^A-Za-z0-9._/~^-]/.test(ref)) {
    throw new TypeError('无效的 Git ref');
  }
}

async function resolveCommit(projectDir: string, ref: string): Promise<string | null> {
  try {
    return (await gitText(projectDir, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)).trim();
  } catch (error) {
    if (gitExit(error, 1)) return null;
    throw error;
  }
}

function projectRelPath(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  if (/[:\0]/.test(normalized) || normalized.split('/').some(part => {
    const lower = part.toLowerCase();
    return !part || part === '.' || part === '..' || lower === '.git' ||
      (process.platform === 'win32' && (/[. ]$/.test(part) || /^(aux|con|nul|prn|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)));
  })) throw new TypeError('relPath 须为项目内的相对文件路径');
  return normalized;
}

async function readWorktree(root: string, relPath: string): Promise<Buffer | null> {
  try {
    const file = await fs.realpath(path.join(root, relPath));
    const relative = path.relative(root, file);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      throw new TypeError('relPath 指向项目目录外的文件');
    }
    if (!relative) return null;
    projectRelPath(relative);
    const expected = await fs.lstat(file, { bigint: true });
    if (!expected.isFile()) return null;
    const handle = await fs.open(file, 'r');
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || await fs.realpath(file) !== file) {
        throw new TypeError('读取时 relPath 指向的文件已变更');
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (missingFile(error) || (error as NodeJS.ErrnoException).code === 'EISDIR') return null;
    throw error;
  }
}

async function readBlob(projectDir: string, commit: string, relPath: string): Promise<Buffer | null> {
  const object = `${commit}:${relPath}`;
  try {
    if ((await gitText(projectDir, 'cat-file', '-t', object)).trim() !== 'blob') return null;
    return await git(projectDir, 'show', '--no-textconv', object, '--');
  } catch (error) {
    if (gitExit(error, 128)) return null;
    throw error;
  }
}

export async function readProjectFileAtRef(projectDir: string, relPath: string, ref?: string) {
  relPath = projectRelPath(relPath);
  ref ||= 'WORKTREE';
  let bytes: Buffer | null = null;
  if (ref === 'WORKTREE') {
    const root = await fs.realpath(projectDir).catch(error => {
      if (missingFile(error)) return null;
      throw error;
    });
    if (root) bytes = await readWorktree(root, relPath);
  } else {
    validateRef(ref);
    if (await isProjectRepository(projectDir)) {
      const commit = await resolveCommit(projectDir, ref);
      if (commit) bytes = await readBlob(projectDir, commit, relPath);
    }
  }
  return { ok: true as const, relPath, ref, exists: bytes !== null, content: bytes?.toString('utf8') ?? null, size: bytes?.length ?? 0 };
}

type FileType = 'sch' | 'pcb' | 'panel' | 'eprj3' | 'md' | 'yaml' | 'other';
type GitFile = { relPath: string; status: string; previousPath?: string };
type EdaSummary = { schFiles: number; pcbFiles: number; docFiles: number; otherFiles: number };
type GitCommit = {
  hash: string;
  shortHash: string;
  message: string;
  author: string;
  date: string;
  filesChanged: number;
  hasSessionDigest: boolean;
  edaSummary: EdaSummary;
  files: Array<{ relPath: string; status: string }>;
};

function fileTypeOf(relPath: string): FileType {
  switch (path.posix.extname(relPath).toLowerCase()) {
    case '.esch2': return 'sch';
    case '.epcb2': return 'pcb';
    case '.epan2': return 'panel';
    case '.eprj3': return 'eprj3';
    case '.md': return 'md';
    case '.yml':
    case '.yaml': return 'yaml';
    default: return 'other';
  }
}

function parseNameStatus(tokens: string[], from: number): { files: GitFile[]; next: number } {
  const files: GitFile[] = [];
  let next = from;
  while (tokens[next]?.trim()) {
    const status = tokens[next++].trim();
    const firstPath = tokens[next++];
    if (/^[RC]/.test(status)) files.push({ status, previousPath: firstPath, relPath: tokens[next++] });
    else files.push({ status, relPath: firstPath });
  }
  return { files, next };
}

function parseLog(log: string): GitCommit[] {
  const commits: GitCommit[] = [];
  const tokens = log.split('\0');
  let index = 0;
  while (index < tokens.length - 1) {
    if (!tokens[index++]) {
      const [hash, shortHash, message, author, date] = tokens.slice(index, index + 5);
      if (!hash) break;
      const { files, next } = parseNameStatus(tokens, index + 5);
      index = next;
      const edaSummary: EdaSummary = { schFiles: 0, pcbFiles: 0, docFiles: 0, otherFiles: 0 };
      const isDigest = (relPath?: string) => relPath?.startsWith('.eda-agent/history/');
      let hasSessionDigest = false;
      for (const { relPath, previousPath } of files) {
        hasSessionDigest ||= Boolean(isDigest(relPath) || isDigest(previousPath));
        const type = fileTypeOf(relPath);
        if (type === 'sch') edaSummary.schFiles++;
        else if (type === 'pcb') edaSummary.pcbFiles++;
        else if (type === 'md' || type === 'yaml') edaSummary.docFiles++;
        else edaSummary.otherFiles++;
      }
      commits.push({
        hash, shortHash, message, author, date, filesChanged: files.length, hasSessionDigest, edaSummary,
        files: files.map(({ relPath, status }) => ({ relPath, status })),
      });
    }
  }
  return commits;
}

export async function getProjectGitHistory(projectDir: string, limit = 30) {
  const isGit = await isProjectRepository(projectDir);
  if (!isGit) return { isGit, branch: null, headHash: null, dirty: false, commits: [] as GitCommit[] };
  limit = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.trunc(limit), 100) : 30;
  const [branch, headHash, status] = await Promise.all([
    gitText(projectDir, 'symbolic-ref', '--quiet', '--short', 'HEAD').then(value => value.trim()).catch(error => {
      if (gitExit(error, 1)) return null;
      throw error;
    }),
    resolveCommit(projectDir, 'HEAD'),
    gitText(projectDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'),
  ]);
  const log = headHash ? await gitText(projectDir, '-c', 'log.showSignature=false', 'log', '-n', String(limit),
    '--format=%x00%H%x00%h%x00%s%x00%an%x00%aI', '--name-status', '-z', '--diff-merges=first-parent',
    '--find-renames', '--no-ext-diff', '--no-textconv', headHash, '--') : '';
  return { isGit, branch, headHash, dirty: status.length > 0, commits: parseLog(log) };
}

type SemanticSummary = Pick<EdaFileDiffResult['summary'], 'added' | 'removed' | 'moved' | 'modified' | 'noiseFilteredCount'>;
type DiffFile = { relPath: string; fileType: FileType; gitStatus: string; noiseOnly: boolean; semanticSummary: SemanticSummary | null };
type DiffResult = {
  isGit: boolean;
  baseRef: string | null;
  headRef: string | null;
  files: DiffFile[];
  selectedFileDiff: EdaFileDiffResult | null;
};

const semanticTypes = new Set<FileType>(['sch', 'pcb', 'panel']);
const defaultTypes = new Set<FileType>(['sch', 'pcb', 'md', 'yaml']);
const diffFlags = ['--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'];

async function listChanges(projectDir: string, base: string | null, head: string | null): Promise<GitFile[]> {
  let tracked: GitFile[];
  if (base) {
    const refs = head ? [base, head] : [base];
    tracked = parseNameStatus((await gitText(projectDir, 'diff', ...diffFlags, ...refs, '--')).split('\0'), 0).files;
  } else if (head) {
    tracked = parseNameStatus((await gitText(projectDir, 'diff-tree', '--root', '--no-commit-id', '-r',
      ...diffFlags, head, '--')).split('\0'), 0).files;
  } else {
    const [indexed, deleted] = await Promise.all([
      gitText(projectDir, 'ls-files', '-z', '--cached', '--'),
      gitText(projectDir, 'ls-files', '-z', '--deleted', '--'),
    ]);
    const missing = new Set(deleted.split('\0'));
    tracked = [...new Set(indexed.split('\0'))].filter(relPath => !missing.has(relPath))
      .map(relPath => ({ relPath, status: 'A' }));
  }
  if (head) return tracked;

  const byPath = new Map(tracked.map(file => [file.relPath, file]));
  const untracked = (await gitText(projectDir, 'ls-files', '-z', '--others', '--exclude-standard', '--')).split('\0');
  for (const relPath of untracked) {
    if (!relPath) continue;
    const type = fileTypeOf(relPath);
    if (byPath.get(relPath)?.status === 'D') byPath.set(relPath, { relPath, status: 'M' });
    else if (semanticTypes.has(type) || defaultTypes.has(type)) byPath.set(relPath, { relPath, status: 'A' });
  }
  return [...byPath.values()];
}

export async function getProjectSemanticDiff(
  projectDir: string, options: { baseRef?: string; headRef?: string; relPath?: string } = {},
): Promise<DiffResult> {
  const { baseRef, headRef } = options;
  if (baseRef !== undefined) validateRef(baseRef);
  if (headRef !== undefined) validateRef(headRef);
  const selectedPath = options.relPath === undefined ? undefined : projectRelPath(options.relPath);
  const isGit = await isProjectRepository(projectDir);
  const result: DiffResult = { isGit, baseRef: null, headRef: null, files: [], selectedFileDiff: null };
  if (!isGit) return result;
  const worktree = !headRef || headRef === 'WORKTREE';
  const requestedBase = baseRef ?? (worktree ? 'HEAD' : `${headRef}~1`);
  const head = worktree ? null : await resolveCommit(projectDir, headRef);
  const base = await resolveCommit(projectDir, requestedBase);
  if (!worktree && !head) throw new TypeError(`找不到 Git ref ${headRef}`);
  if (baseRef && !base) throw new TypeError(`找不到 Git ref ${baseRef}`);
  result.baseRef = base ? requestedBase : null;
  result.headRef = worktree ? 'WORKTREE' : headRef;

  const root = worktree ? await fs.realpath(projectDir) : null;
  let fallback: EdaFileDiffResult | null = null;
  for (const { relPath, status, previousPath } of await listChanges(projectDir, base, head)) {
    const fileType = fileTypeOf(relPath);
    const file: DiffFile = { relPath, fileType, gitStatus: status, noiseOnly: false, semanticSummary: null };
    result.files.push(file);
    const semantic = semanticTypes.has(fileType);
    const explicit = selectedPath === relPath;
    const preferred = defaultTypes.has(fileType);
    const auto = !selectedPath && !result.selectedFileDiff && (preferred || (fileType === 'eprj3' && !fallback));
    if (!semantic && !explicit && !auto) continue;

    const [before, after] = await Promise.all([
      base && !/^[AC]/.test(status) ? readBlob(projectDir, base, previousPath ?? relPath) : null,
      status === 'D' ? null : head ? readBlob(projectDir, head, relPath) : readWorktree(root!, relPath).catch(error => {
        // A tracked symlink may point outside the project. Its target is never part of the diff.
        if (error instanceof TypeError) return null;
        throw error;
      }),
    ]);
    const diff = computeEdaFileDiff(before?.toString('utf8') ?? '', after?.toString('utf8') ?? '', relPath);
    const { added, removed, moved, modified, noiseFilteredCount } = diff.summary;
    const substantive = diff.kind === 'eda-semantic'
      ? added + removed + moved + modified > 0 : Boolean(diff.textDiff?.unified);
    if (semantic) {
      file.semanticSummary = { added, removed, moved, modified, noiseFilteredCount };
      file.noiseOnly = !substantive && noiseFilteredCount > 0;
    }
    if (explicit || (auto && preferred && substantive)) result.selectedFileDiff = diff;
    if (!selectedPath && !fallback && substantive && (fileType === 'panel' || fileType === 'eprj3')) fallback = diff;
  }
  result.selectedFileDiff ??= fallback;
  return result;
}
