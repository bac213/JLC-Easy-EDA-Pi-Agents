import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const gitignoreRules = [
  '# EDA agent workspace',
  '!/.eda-agent/',
  '!/.eda-agent/plan.yaml',
  '!/.eda-agent/modules/',
  '!/.eda-agent/modules/**',
  '!/.eda-agent/pcb/',
  '!/.eda-agent/pcb/**',
  '!/.eda-agent/history/',
  '!/.eda-agent/history/**',
  '!/.eda-agent/.eda-project.json',
  '.tmp/',
  '*.log',
  '.DS_Store',
  'Thumbs.db',
  '/.eda-agent/sessions/',
  '/.eda-agent/cache/',
];

function normalizedProjectDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.replace(/\\/g, '/').toLowerCase() : resolved;
}

async function readDirectory(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

async function statIfPresent(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function isEprj3ProjectDir(dirPath: string): Promise<boolean> {
  return (await readDirectory(dirPath)).some(entry => entry.isFile() && /\.eprj3$/i.test(entry.name));
}

export function resolveWorktreesRoot(piAgentDir: string, projectDir: string): string {
  const projectKey = createHash('sha1').update(normalizedProjectDir(projectDir)).digest('hex').slice(0, 12);
  return path.resolve(piAgentDir, '..', 'worktrees', projectKey);
}

export async function ensureProjectGitignore(projectDir: string): Promise<void> {
  const file = path.join(projectDir, '.gitignore');
  const original = await fs.readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const lf = original.includes('\r\n') ? '\r\n' : '\n';
  const block = gitignoreRules.join(lf) + lf;
  if (original.endsWith(block)) return;
  const prefix = original && !original.endsWith('\n') ? original + lf : original;
  await fs.writeFile(file, prefix + block, 'utf8');
}

export async function archiveSessionDigest(projectDir: string) {
  const agentDir = path.join(projectDir, '.eda-agent');
  const sessionsDir = path.join(agentDir, 'sessions');
  const historyDir = path.join(agentDir, 'history');
  const digestPath = path.join(historyDir, 'sessions-digest.jsonl');
  const sessionFiles = (await readDirectory(sessionsDir))
    .filter(entry => entry.isFile() && /\.jsonl$/i.test(entry.name))
    .map(entry => entry.name)
    .sort();
  let entryCount = 0;
  let strippedImages = 0;
  const omitted = (value: string) => {
    strippedImages++;
    return `[omitted-binary:${Buffer.byteLength(value)}B]`;
  };
  const stripImage = (key: string, value: unknown) => {
    if (typeof value !== 'string') return value;
    if (value.length > 2048 && /^(data|base64|image_url)$/i.test(key)) return omitted(value);
    return value.replace(/data:image\/[^\s;,]+(?:;[^\s;,]+)*;base64,[a-z\d+/=_-]+/gi, omitted);
  };

  await fs.mkdir(historyDir, { recursive: true });
  const temp = path.join(historyDir, `.sessions-digest-${randomUUID()}.tmp`);
  try {
    const output = await fs.open(temp, 'wx');
    try {
      for (const name of sessionFiles) {
        const input = createReadStream(path.join(sessionsDir, name), { encoding: 'utf8' });
        const lines = createInterface({ input, crlfDelay: Infinity });
        try {
          for await (const line of lines) {
            if (!line.trim()) continue;
            let entry: unknown;
            try {
              entry = JSON.parse(line.replace(/^\uFEFF/, ''));
            } catch {
              // The current session can end in a partially written JSON line.
              continue;
            }
            await output.writeFile(JSON.stringify(entry, stripImage) + '\n');
            entryCount++;
          }
        } finally {
          lines.close();
          input.destroy();
        }
      }
    } finally {
      await output.close();
    }
    await fs.rename(temp, digestPath);
  } finally {
    await fs.rm(temp, { force: true });
  }
  return { digestPath, entryCount, strippedImages };
}

const repositoryEnv = { ...process.env };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
  delete repositoryEnv[key];
}

async function git(projectDir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd: projectDir, env: repositoryEnv, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function gitOptional(projectDir: string, exitCode: number, ...args: string[]): Promise<string | null> {
  try {
    return (await git(projectDir, ...args)).trim() || null;
  } catch (error) {
    if ((error as { code?: number }).code === exitCode) return null;
    throw error;
  }
}

async function gitHead(projectDir: string): Promise<string | null> {
  return gitOptional(projectDir, 1, 'rev-parse', '--verify', '--quiet', 'HEAD');
}

async function changedPaths(projectDir: string): Promise<string[]> {
  const entries = (await git(projectDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all')).split('\0');
  const files: string[] = [];
  for (let index = 0; index < entries.length - 1; index++) {
    const entry = entries[index];
    files.push(entry.slice(3));
    // In porcelain -z mode a rename or copy lists the destination first.
    if (/[RC]/.test(entry.slice(0, 2))) index++;
  }
  return files;
}

async function ensureRepository(projectDir: string): Promise<boolean> {
  await ensureProjectGitignore(projectDir);
  const alreadyGit = Boolean(await statIfPresent(path.join(projectDir, '.git')));
  if (!alreadyGit) {
    try {
      await git(projectDir, 'init', '-b', 'main');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
      await git(projectDir, 'init');
    }
  }
  return alreadyGit;
}

async function commitChanges(projectDir: string, message: string): Promise<string | null> {
  for (const [key, fallback] of [['user.name', 'EDA Pi Agent'], ['user.email', 'eda-pi-agent@localhost']]) {
    if ((await gitOptional(projectDir, 1, 'config', '--get', key)) === null) {
      await git(projectDir, 'config', '--local', key, fallback);
    }
  }
  await git(projectDir, 'add', '-A');
  await git(projectDir, 'commit', '-m', message);
  return gitHead(projectDir);
}

const pendingGit = new Map<string, Promise<unknown>>();

export async function withProjectGit<T>(projectDir: string, operation: () => Promise<T>): Promise<T> {
  const key = normalizedProjectDir(await fs.realpath(projectDir));
  const previous = pendingGit.get(key);
  const current = previous ? previous.then(operation, operation) : operation();
  pendingGit.set(key, current);
  try {
    return await current;
  } finally {
    if (pendingGit.get(key) === current) pendingGit.delete(key);
  }
}

export async function initProjectGit(projectDir: string, commitMessage = 'chore: init eprj3 project repository') {
  return withProjectGit(projectDir, async () => {
    const alreadyGit = await ensureRepository(projectDir);
    const commitHash = (await changedPaths(projectDir)).length
      ? await commitChanges(projectDir, commitMessage)
      : await gitHead(projectDir);
    const branch = await gitOptional(projectDir, 1, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    return { initialized: !alreadyGit, alreadyGit, commitHash, branch };
  });
}

export async function createCheckpoint(
  projectDir: string,
  options: { message?: string; includeSessionDigest?: boolean } = {},
) {
  return withProjectGit(projectDir, async () => {
    const digestEntries = options.includeSessionDigest === false
      ? 0 : (await archiveSessionDigest(projectDir)).entryCount;
    await ensureRepository(projectDir);
    const changedFiles = await changedPaths(projectDir);
    const committed = changedFiles.length > 0;
    const commitHash = committed
      ? await commitChanges(projectDir, options.message ?? 'chore: checkpoint eprj3 project')
      : await gitHead(projectDir);
    return { committed, commitHash, digestEntries, changedFiles };
  });
}

export async function getProjectGitStatus(projectDir: string) {
  const gitEntry = await statIfPresent(path.join(projectDir, '.git'));
  const isGit = Boolean(gitEntry?.isFile() || gitEntry?.isDirectory());
  const hasAgentDir = Boolean((await statIfPresent(path.join(projectDir, '.eda-agent')))?.isDirectory());
  if (!isGit) {
    return { isGit, branch: null, commitHash: null, dirty: false, changedCount: 0, commitCount: 0, hasAgentDir };
  }
  const [branch, commitHash, files] = await Promise.all([
    gitOptional(projectDir, 1, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    gitHead(projectDir),
    changedPaths(projectDir),
  ]);
  const commitCount = commitHash ? Number(await git(projectDir, 'rev-list', '--count', commitHash)) : 0;
  return { isGit, branch, commitHash, dirty: files.length > 0, changedCount: files.length, commitCount, hasAgentDir };
}
