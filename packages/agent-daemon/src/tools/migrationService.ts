import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { EdaBridge } from '../bridge/edaBridge.js';
import type { createEdaEnvironment } from '../bridge/edaEnvironment.js';
import { createMergeService } from './eprj3MergeService.js';
import { initProjectGit, isEprj3ProjectDir } from './eprj3WorkspaceService.js';

export interface StagingItem {
  id: string;
  name: string;
  sourceType: 'online-export' | 'online-backup' | 'local-epro2';
  sourceUuid?: string;
  sourceTeamName?: string;
  filePath: string;
  fileSize: number;
  legacyShadowPath?: string;
  hasLegacyAgentDir: boolean;
  exportedAt: string;
  status: 'staged' | 'imported' | 'skipped' | 'failed';
  importedAt?: string;
  importedDirPath?: string;
  lastError?: string;
}

export interface MigrationJob {
  id: string;
  kind: 'export-online' | 'import-eprj3';
  status: 'running' | 'completed' | 'failed';
  total: number;
  completed: number;
  currentItem?: string;
  startedAt: string;
  finishedAt?: string;
  results: Array<{
    id: string;
    name: string;
    ok: boolean;
    status: 'succeeded' | 'skipped' | 'failed';
    filePath?: string;
    importedDirPath?: string;
    copiedAgentDir?: boolean;
    gitInitialized?: boolean;
    mergeSessionId?: string;
    error?: string;
  }>;
}

export interface OnlineProject {
  uuid: string;
  name: string;
  teamName?: string;
  shadowPath?: string;
}

export interface BackupItem {
  name: string;
  zipPath: string;
}

export interface ImportOptions {
  ids?: string[];
  targetFolderPath: string;
  conflictPolicy?: 'skip' | 'rename' | 'merge';
  copyLegacyAgentDir?: boolean;
  initGit?: boolean;
}

type JobResult = MigrationJob['results'][number];
type Environment = Awaited<ReturnType<ReturnType<typeof createEdaEnvironment>>>;
type EnvironmentState = {
  runMode: Environment['runMode'];
  configPaths: Pick<Environment['configPaths'], 'APP_PROJECT_DIR'>;
};
type MigrationBridge = Pick<EdaBridge, 'callEda'> & {
  evalScript?: (code: string, args: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  callCliCommand?: EdaBridge['callCliCommand'];
};

const MAX_INLINE_IMPORT_BYTES = 64 * 1024 * 1024;
const IPC_CHUNK_RAW_BYTES = 900_000;

const EXPORT_PROJECT_START_SCRIPT = `
const { uuid, fileName, chunkBytes } = __CLI__.args;
const file = await eda.sys_FileManager.getProjectFileByProjectUuid(uuid, fileName, undefined, 'epro2');
if (!file) return { missing: true };
const bytes = new Uint8Array(await file.arrayBuffer());
const toB64 = (slice) => {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < slice.length; i += step) {
    binary += String.fromCharCode(...slice.subarray(i, i + step));
  }
  return btoa(binary);
};
if (bytes.byteLength <= chunkBytes) {
  return { done: true, size: bytes.byteLength, base64: toB64(bytes) };
}
const store = (globalThis.__edaPiMigrationExports ||= new Map());
const now = Date.now();
for (const [key, entry] of store.entries()) {
  if (now - entry.createdAt > 10 * 60 * 1000) store.delete(key);
}
const transferId = 'exp_' + now + '_' + Math.random().toString(36).slice(2, 10);
store.set(transferId, { bytes, createdAt: now });
return { done: false, transferId, size: bytes.byteLength };
`;

const EXPORT_PROJECT_CHUNK_SCRIPT = `
const { transferId, offset, length, release } = __CLI__.args;
const store = globalThis.__edaPiMigrationExports;
if (release) {
  if (store) store.delete(transferId);
  return { released: true };
}
const entry = store && store.get(transferId);
if (!entry) throw new Error('导出传输缓存已失效，请重试');
const end = Math.min(entry.bytes.byteLength, offset + length);
const slice = entry.bytes.subarray(offset, end);
let binary = '';
const step = 0x8000;
for (let i = 0; i < slice.length; i += step) {
  binary += String.fromCharCode(...slice.subarray(i, i + step));
}
const done = end >= entry.bytes.byteLength;
if (done) store.delete(transferId);
return { base64: btoa(binary), byteLength: slice.byteLength, nextOffset: end, done };
`;

const IMPORT_UPLOAD_CHUNK_SCRIPT = `
const { uploadId, base64, release } = __CLI__.args;
const store = (globalThis.__edaPiMigrationUploads ||= new Map());
if (release) {
  store.delete(uploadId);
  return { released: true };
}
const now = Date.now();
for (const [key, entry] of store.entries()) {
  if (now - entry.createdAt > 10 * 60 * 1000) store.delete(key);
}
let entry = store.get(uploadId);
if (!entry) {
  entry = { chunks: [], createdAt: now };
  store.set(uploadId, entry);
}
const binary = atob(base64);
const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
entry.chunks.push(bytes);
return { chunks: entry.chunks.length };
`;

const IMPORT_PROJECT_SCRIPT = `
const { filePath, fileName, folderPath, base64, uploadId } = __CLI__.args;
let file;
if (uploadId !== undefined) {
  const store = globalThis.__edaPiMigrationUploads;
  const entry = store && store.get(uploadId);
  if (store) store.delete(uploadId);
  if (!entry) return { readError: '分片上传缓存已失效' };
  file = new File(entry.chunks, fileName);
} else if (base64 === undefined) {
  try {
    file = await eda.sys_FileSystem.readFileFromFileSystem(filePath);
  } catch (error) {
    return { readError: String(error) };
  }
  if (!file) return { readError: 'EDA 客户端无法读取文件' };
} else {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  file = new File([bytes], fileName);
}
const project = await eda.sys_FileManager.importProjectByProjectFile(
  file, 'JLCEDA Pro', undefined,
  { operation: 'Offline Client Local Path', folderPath, fileFormat: 'eprj3' },
);
return { project: project ?? null };
`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function missingAsNull<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function pathKey(value: string): string {
  const absolute = path.resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function nameKey(value: string): string {
  return value.trim().toLowerCase();
}

function safeName(value: string): string {
  const name = value.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '').slice(0, 80).replace(/[. ]+$/, '');
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) return '_' + name;
  return name || 'project';
}

function itemId(source: string, key: string): string {
  return createHash('sha256').update(source + '\0' + key).digest('hex').slice(0, 24);
}

async function writeAtomically(file: string, content: string | Buffer): Promise<void> {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, content, { flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function hasAgentAssets(shadowPath: string): Promise<boolean> {
  const agentDir = path.join(shadowPath, '.eda-agent');
  if (!(await missingAsNull(fs.lstat(agentDir)))?.isDirectory()) return false;
  return (await fs.readdir(agentDir)).length > 0;
}

async function readLegacyShadows(root: string) {
  const dirs = await missingAsNull(fs.readdir(root, { withFileTypes: true })) ?? [];
  const shadows: Array<{ dir: string; uuid?: string; name?: string; hasAgentDir: boolean }> = [];
  for (const entry of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const raw = await missingAsNull(fs.readFile(path.join(dir, '.eda-project.json'), 'utf8'));
    if (!raw) continue;
    let meta: { uuid?: unknown; name?: unknown } | null;
    try {
      meta = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    const uuid = typeof meta?.uuid === 'string' ? meta.uuid : undefined;
    const name = typeof meta?.name === 'string' ? meta.name : undefined;
    if (uuid || name) shadows.push({ dir, uuid, name, hasAgentDir: await hasAgentAssets(dir) });
  }
  return shadows;
}

function matchLegacyShadow(
  shadows: Awaited<ReturnType<typeof readLegacyShadows>>,
  name: string,
  uuid?: string,
  hint?: string,
) {
  const matches = (shadow: (typeof shadows)[number]) => !!shadow.name && nameKey(shadow.name) === nameKey(name);
  const hinted = hint && shadows.find(shadow => pathKey(shadow.dir) === pathKey(hint) &&
    ((!uuid || !shadow.uuid) ? matches(shadow) : shadow.uuid === uuid));
  const names = shadows.filter(matches);
  return (uuid ? shadows.find(shadow => shadow.uuid === uuid) : undefined)
    || hinted || names.find(shadow => shadow.hasAgentDir) || names[0];
}

async function copyMissingFiles(source: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      const existing = await missingAsNull(fs.lstat(to));
      if (!existing || existing.isDirectory()) await copyMissingFiles(from, to);
    } else if (entry.isFile()) {
      try {
        await fs.copyFile(from, to, constants.COPYFILE_EXCL);
      } catch (error) {
        if (!(await missingAsNull(fs.lstat(to)))) throw error;
      }
    }
  }
}

async function migrateAgentAssets(item: StagingItem, projectDir: string, migratedAt: string): Promise<boolean> {
  const shadow = item.legacyShadowPath;
  if (!shadow || !await hasAgentAssets(shadow)) return false;
  const agentDir = path.join(projectDir, '.eda-agent');
  const existing = await missingAsNull(fs.lstat(agentDir));
  if (existing && !existing.isDirectory()) throw new Error('目标工程的 .eda-agent 路径不是目录');
  await copyMissingFiles(path.join(shadow, '.eda-agent'), agentDir);
  const metaPath = path.join(agentDir, '.eda-project.json');
  const metaStat = await missingAsNull(fs.lstat(metaPath));
  if (metaStat && !metaStat.isFile()) throw new Error('目标工程的 .eda-project.json 路径不是文件');
  const existingMeta = metaStat ? JSON.parse((await fs.readFile(metaPath, 'utf8')).replace(/^\uFEFF/, '')) : {};
  await writeAtomically(metaPath, JSON.stringify({
    ...existingMeta,
    mode: 'half_offline',
    name: item.name,
    migratedFromUuid: item.sourceUuid ?? null,
    migratedAt,
  }, null, 2) + '\n');
  return true;
}

async function findImportedProject(folder: string, before: Set<string>, friendlyName: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidates: string[] = [];
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || before.has(pathKey(path.join(folder, entry.name)))) continue;
      const dir = path.join(folder, entry.name);
      if (await isEprj3ProjectDir(dir)) candidates.push(dir);
    }
    const matches = candidates.filter(dir => nameKey(path.basename(dir).replace(/\.eprj3$/i, '')) === nameKey(friendlyName));
    if (matches.length === 1) return matches[0];
    if (candidates.length === 1) return candidates[0];
    if (attempt < 19) await delay(100);
  }
  throw new Error('无法唯一定位 EDA 导入后新建的 .eprj3 工程目录');
}

async function reserveImportFolder(root: string, name: string): Promise<string> {
  for (let suffix = 2; ; suffix++) {
    const folder = path.join(root, `${name}_${suffix}`);
    if (await missingAsNull(fs.lstat(folder + '.eprj3'))) continue;
    try {
      await fs.mkdir(folder);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

export function createMigrationService({
  piAgentDir, bridge, getEdaEnvironment,
}: {
  piAgentDir: string;
  bridge: MigrationBridge;
  getEdaEnvironment: (refresh?: boolean, options?: { diskOnly?: boolean }) => Promise<EnvironmentState>;
}) {
  const stagingDir = path.resolve(piAgentDir, '..', 'migration-staging');
  const filesDir = path.join(stagingDir, 'files');
  const manifestPath = path.join(stagingDir, 'manifest.json');
  const workspacesRoot = path.resolve(piAgentDir, '..', 'workspaces');
  // File-level merge sessions live next to the staging files and never touch the target folder.
  const merge = createMergeService({ stagingDir, bridge });
  let activeJob: MigrationJob | null = null;
  let changing = false;
  let lastEnvironment: EnvironmentState | undefined;

  async function readManifest(): Promise<StagingItem[]> {
    const raw = await missingAsNull(fs.readFile(manifestPath, 'utf8'));
    if (raw === null) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error('迁移暂存清单格式错误');
    return data;
  }

  async function saveManifest(manifest: StagingItem[]): Promise<void> {
    await fs.mkdir(stagingDir, { recursive: true });
    await writeAtomically(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }

  async function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (changing) throw new Error('迁移暂存正在更新或有批量任务正在运行，请稍后重试');
    changing = true;
    try {
      return await operation();
    } finally {
      changing = false;
    }
  }

  async function runJob<T extends { name: string }>(
    kind: MigrationJob['kind'],
    items: T[],
    identify: (item: T) => string,
    processItem: (item: T, result: JobResult) => Promise<void>,
  ) {
    const job: MigrationJob = {
      id: randomUUID(), kind, status: 'running', total: items.length, completed: 0,
      startedAt: new Date().toISOString(), results: [],
    };
    activeJob = job;
    try {
      for (const item of items) {
        job.currentItem = item.name;
        const result: JobResult = { id: identify(item), name: item.name, ok: true, status: 'succeeded' };
        await processItem(item, result);
        job.results.push(result);
        job.completed++;
      }
      job.status = 'completed';
    } catch (error) {
      job.status = 'failed';
      throw error;
    } finally {
      delete job.currentItem;
      job.finishedAt = new Date().toISOString();
    }
    const count = (status: JobResult['status']) => job.results.filter(result => result.status === status).length;
    return { jobId: job.id, results: job.results, total: job.total,
      succeeded: count('succeeded'), skipped: count('skipped'), failed: count('failed') };
  }

  function isManagedExport(item: StagingItem): boolean {
    return item.sourceType === 'online-export' && pathKey(path.dirname(item.filePath)) === pathKey(filesDir)
      && /\.epro2$/i.test(item.filePath);
  }

  async function checkManagedFilesDir(): Promise<boolean> {
    const root = await missingAsNull(fs.lstat(stagingDir));
    const files = root?.isDirectory() ? await missingAsNull(fs.lstat(filesDir)) : null;
    if ((root && !root.isDirectory()) || (files && !files.isDirectory())) {
      throw new Error('迁移暂存路径必须是普通目录');
    }
    return Boolean(files);
  }

  async function writeExport(project: OnlineProject, bytes: Buffer, previous?: StagingItem): Promise<string> {
    if (!await checkManagedFilesDir()) await fs.mkdir(filesDir, { recursive: true });
    if (previous && isManagedExport(previous)) {
      await writeAtomically(previous.filePath, bytes);
      return previous.filePath;
    }
    const stem = safeName(project.name) + '_' + safeName(project.uuid.slice(0, 8));
    for (let suffix = 1; ; suffix++) {
      const file = path.join(filesDir, stem + (suffix === 1 ? '' : '_' + suffix) + '.epro2');
      let handle;
      try {
        handle = await fs.open(file, 'wx');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      try {
        try {
          await handle.writeFile(bytes);
        } finally {
          await handle.close();
        }
      } catch (error) {
        await fs.rm(file, { force: true });
        throw error;
      }
      return file;
    }
  }

  async function exportProjectBytes(project: OnlineProject): Promise<Buffer> {
    const fileName = safeName(project.name);
    if (bridge.evalScript) {
      type StartReply = {
        missing?: boolean;
        done?: boolean;
        transferId?: string;
        size?: number;
        base64?: string;
      };
      const start = await bridge.evalScript(
        EXPORT_PROJECT_START_SCRIPT,
        { uuid: project.uuid, fileName, chunkBytes: IPC_CHUNK_RAW_BYTES },
        60000,
      ) as StartReply | null;
      if (!start || start.missing) {
        throw new Error('EDA 未返回有效的工程文件');
      }
      if (start.done && typeof start.base64 === 'string') {
        const bytes = Buffer.from(start.base64, 'base64');
        if (!bytes.length || (typeof start.size === 'number' && start.size !== bytes.length)) {
          throw new Error('EDA 返回的工程文件为空或大小不一致');
        }
        return bytes;
      }
      if (!start.transferId || typeof start.size !== 'number' || start.size <= 0) {
        throw new Error('EDA 分片导出初始化失败');
      }
      const transferId = start.transferId;
      const chunks: Buffer[] = [];
      let offset = 0;
      let finished = false;
      try {
        while (offset < start.size) {
          type ChunkReply = { base64?: string; byteLength?: number; nextOffset?: number; done?: boolean };
          const part = await bridge.evalScript(
            EXPORT_PROJECT_CHUNK_SCRIPT,
            { transferId, offset, length: IPC_CHUNK_RAW_BYTES },
            45000,
          ) as ChunkReply | null;
          if (!part || typeof part.base64 !== 'string') {
            throw new Error('EDA 分片导出数据异常');
          }
          const buf = Buffer.from(part.base64, 'base64');
          chunks.push(buf);
          offset = typeof part.nextOffset === 'number' ? part.nextOffset : offset + buf.length;
          if (part.done || buf.length === 0) {
            finished = true;
            break;
          }
        }
      } finally {
        if (!finished) {
          await bridge.evalScript(EXPORT_PROJECT_CHUNK_SCRIPT, { transferId, release: true }, 10000).catch(() => {});
        }
      }
      const bytes = Buffer.concat(chunks);
      if (!bytes.length || bytes.length !== start.size) {
        throw new Error(`EDA 分片导出大小校验失败（期望 ${start.size} B，实收 ${bytes.length} B）`);
      }
      return bytes;
    }

    const reply = await bridge.callEda(
      'sys_FileManager.getProjectFileByProjectUuid',
      [project.uuid, fileName, undefined, 'epro2'],
      45000,
    ) as { __edaBlob?: boolean; base64?: string; size?: number } | null;
    if (reply?.__edaBlob !== true || typeof reply.base64 !== 'string') {
      throw new Error('EDA 未返回有效的工程文件');
    }
    const bytes = Buffer.from(reply.base64, 'base64');
    if (!bytes.length || (typeof reply.size === 'number' && reply.size !== bytes.length)) {
      throw new Error('EDA 返回的工程文件为空或大小不一致');
    }
    return bytes;
  }

  async function importFile(filePath: string, folderPath: string): Promise<string> {
    const args = { filePath, fileName: path.basename(filePath), folderPath };
    if (!bridge.evalScript) throw new Error('批量导入需要连接嘉立创 EDA 客户端的 CLI 通道');
    type Reply = { readError?: string; project?: { friendlyName?: string; name?: string } | null };
    let reply = await bridge.evalScript(IMPORT_PROJECT_SCRIPT, args, 60000) as Reply | null;
    if (reply?.readError !== undefined) {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size > MAX_INLINE_IMPORT_BYTES) {
        throw new Error(`EDA 客户端读取文件失败，分片兜底仅支持 64 MB 以内的文件（${reply.readError}）`);
      }
      const bytes = await fs.readFile(filePath);
      if (bytes.length > MAX_INLINE_IMPORT_BYTES) throw new Error('文件已超过 64 MB 的导入兜底限制');
      if (bytes.length <= IPC_CHUNK_RAW_BYTES) {
        reply = await bridge.evalScript(IMPORT_PROJECT_SCRIPT, { ...args, base64: bytes.toString('base64') }, 60000) as Reply | null;
      } else {
        const uploadId = `imp_${randomUUID()}`;
        let imported = false;
        try {
          for (let offset = 0; offset < bytes.length; offset += IPC_CHUNK_RAW_BYTES) {
            const slice = bytes.subarray(offset, Math.min(bytes.length, offset + IPC_CHUNK_RAW_BYTES));
            await bridge.evalScript(
              IMPORT_UPLOAD_CHUNK_SCRIPT,
              { uploadId, base64: slice.toString('base64') },
              45000,
            );
          }
          imported = true;
          reply = await bridge.evalScript(IMPORT_PROJECT_SCRIPT, { ...args, uploadId }, 60000) as Reply | null;
        } finally {
          if (!imported) {
            await bridge.evalScript(IMPORT_UPLOAD_CHUNK_SCRIPT, { uploadId, release: true }, 10000).catch(() => {});
          }
        }
      }
    }
    if (!reply?.project) throw new Error(reply?.readError || 'EDA 客户端未返回导入的本地工程');
    return reply.project.friendlyName ?? reply.project.name ?? '';
  }

  return {
    async getState() {
      // The CLI serializes invocations. Polling a job must remain independent of editor calls.
      const running = activeJob?.status === 'running';
      const environment = running && lastEnvironment
        ? lastEnvironment : await getEdaEnvironment(false, { diskOnly: running });
      if (!running) lastEnvironment = environment;
      return {
        runMode: environment.runMode, targetDefaultDir: environment.configPaths.APP_PROJECT_DIR[0] ?? null,
        stagingDir, manifest: await readManifest(), activeJob: activeJob ? structuredClone(activeJob) : null,
        mergeSessions: await merge.listSessions(),
      };
    },

    exportOnlineProjects(projects: OnlineProject[]) {
      return exclusive(async () => {
        const manifest = await readManifest();
        const shadows = await readLegacyShadows(workspacesRoot);
        const idFor = (project: OnlineProject) => itemId('online-export', project.uuid);
        const job = await runJob('export-online', projects, idFor, async (project, result) => {
          let item: StagingItem;
          const priorIndex = manifest.findIndex(entry => entry.id === result.id);
          try {
            const bytes = await exportProjectBytes(project);
            const shadow = matchLegacyShadow(shadows, project.name, project.uuid, project.shadowPath);
            const filePath = await writeExport(project, bytes, manifest[priorIndex]);
            item = {
              id: result.id, name: project.name, sourceType: 'online-export', sourceUuid: project.uuid,
              ...(project.teamName !== undefined && { sourceTeamName: project.teamName }),
              ...(shadow && { legacyShadowPath: shadow.dir }), filePath, fileSize: bytes.length,
              hasLegacyAgentDir: shadow?.hasAgentDir ?? false, exportedAt: new Date().toISOString(), status: 'staged',
            };
          } catch (error) {
            Object.assign(result, { ok: false, status: 'failed', error: errorMessage(error) });
            return;
          }
          if (priorIndex < 0) manifest.push(item);
          else manifest[priorIndex] = item;
          await saveManifest(manifest);
          result.filePath = item.filePath;
        });
        const { jobId, results, total, succeeded, failed } = job;
        return { jobId, results, summary: { total, succeeded, failed }, manifest };
      });
    },

    stageBackups({ items = [], customDir }: { items?: BackupItem[]; customDir?: string }) {
      return exclusive(async () => {
        const candidates: Array<BackupItem & { sourceType: 'local-epro2' | 'online-backup' }> =
          items.map(item => ({ ...item, sourceType: 'online-backup' }));
        if (customDir) {
          const entries = await fs.readdir(path.resolve(customDir), { withFileTypes: true });
          for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const extension = path.extname(entry.name).toLowerCase();
            if (entry.isFile() && (extension === '.epro2' || extension === '.zip')) {
              candidates.push({ name: path.parse(entry.name).name, zipPath: path.join(customDir, entry.name),
                sourceType: extension === '.zip' ? 'online-backup' : 'local-epro2' });
            }
          }
        }
        const manifest = await readManifest();
        const shadows = await readLegacyShadows(workspacesRoot);
        let stagedCount = 0;
        for (const candidate of candidates) {
          const filePath = await fs.realpath(path.resolve(candidate.zipPath));
          const stat = await fs.stat(filePath);
          if (!stat.isFile()) throw new Error(`暂存路径不是文件：${filePath}`);
          if (manifest.some(item => pathKey(item.filePath) === pathKey(filePath))) continue;
          const shadow = matchLegacyShadow(shadows, candidate.name,
            candidate.sourceType === 'online-backup' ? candidate.name : undefined);
          manifest.push({
            id: itemId('backup', pathKey(filePath)), name: shadow?.name?.trim() || candidate.name,
            sourceType: candidate.sourceType, filePath, fileSize: stat.size,
            ...(shadow?.uuid && { sourceUuid: shadow.uuid }),
            ...(shadow && { legacyShadowPath: shadow.dir }), hasLegacyAgentDir: shadow?.hasAgentDir ?? false,
            exportedAt: stat.mtime.toISOString(), status: 'staged',
          });
          stagedCount++;
        }
        if (stagedCount) await saveManifest(manifest);
        return { stagedCount, manifest };
      });
    },

    importStagedToEprj3(options: ImportOptions) {
      return exclusive(async () => {
        const environment = await getEdaEnvironment(true);
        lastEnvironment = environment;
        if (environment.runMode === 'online') {
          throw new Error('当前嘉立创 EDA 仍处于全在线模式，请先在客户端设置中切换为半离线模式并重启，再执行批量导入');
        }
        if (environment.runMode !== 'half_offline' && environment.runMode !== 'offline') {
          throw new Error('无法确认嘉立创 EDA 运行模式，请连接半离线或离线客户端后再执行批量导入');
        }
        if (!options.targetFolderPath?.trim()) throw new Error('请选择批量导入的目标文件夹');
        const target = path.resolve(options.targetFolderPath);
        await fs.mkdir(target, { recursive: true });
        const root = await fs.realpath(target);
        if (await isEprj3ProjectDir(root)) throw new Error('请选择工程的上级目录作为批量导入目标');
        const manifest = await readManifest();
        const requested = options.ids ? new Set(options.ids) : null;
        const selected = manifest.filter(item => requested ? requested.has(item.id) : item.status !== 'imported');
        const job = await runJob('import-eprj3', selected, item => item.id, async (item, result) => {
          const next = { ...item, status: 'failed' as StagingItem['status'] };
          delete next.lastError;
          delete next.importedAt;
          delete next.importedDirPath;
          let reservedFolder: string | undefined;
          try {
            const name = safeName(item.name);
            const oldDir = item.status === 'failed' && item.importedDirPath ? item.importedDirPath : undefined;
            const oldParent = oldDir && path.dirname(oldDir);
            if (oldDir && oldParent && (pathKey(oldParent) === pathKey(root) || pathKey(path.dirname(oldParent)) === pathKey(root))
              && (await missingAsNull(fs.lstat(oldDir)))?.isDirectory()
              && pathKey(await fs.realpath(oldDir)) === pathKey(oldDir)
              && await isEprj3ProjectDir(oldDir)) {
              next.importedDirPath = oldDir;
            } else {
              const existing = await fs.readdir(root, { withFileTypes: true });
              const projectNames = new Set([nameKey(item.name), nameKey(name)]);
              const conflicting = existing.filter(entry => projectNames.has(nameKey(entry.name)) ||
                projectNames.has(nameKey(entry.name.replace(/\.eprj3$/i, ''))));
              const conflict = conflicting.length > 0;
              if (conflict && options.conflictPolicy === 'merge') {
                // The incoming project is imported into an isolated session folder; only the
                // files the user later picks are written into the existing local project.
                const localDirs: string[] = [];
                for (const entry of conflicting) {
                  const dir = path.join(root, entry.name);
                  if (entry.isDirectory() && await isEprj3ProjectDir(dir)) localDirs.push(dir);
                }
                if (localDirs.length !== 1) {
                  throw new Error(localDirs.length === 0
                    ? '同名路径不是 .eprj3 工程目录，无法执行文件级合并'
                    : '存在多个同名 .eprj3 工程目录，请先手动整理后再合并');
                }
                const prepared = await merge.prepareSession();
                let created = false;
                try {
                  const before = new Set((await fs.readdir(prepared.incomingDir, { withFileTypes: true }))
                    .map(entry => pathKey(path.join(prepared.incomingDir, entry.name))));
                  const friendlyName = await importFile(item.filePath, prepared.incomingDir);
                  const incomingDir = await findImportedProject(prepared.incomingDir, before, friendlyName || name);
                  const session = await merge.createSession({
                    id: prepared.id, itemId: item.id, name: item.name,
                    source: path.basename(item.filePath), localDir: localDirs[0], incomingDir,
                  });
                  created = true;
                  // The staging item stays "skipped": its status enum is shared with the import path.
                  next.status = 'skipped';
                  next.lastError = '已生成合并会话 ' + session.id;
                  result.status = 'skipped';
                  result.mergeSessionId = session.id;
                } catch (error) {
                  if (!created) {
                    await fs.rm(path.dirname(prepared.incomingDir), { recursive: true, force: true }).catch(() => {});
                  }
                  throw error;
                }
              } else if (conflict && options.conflictPolicy !== 'rename') {
                next.status = 'skipped';
                result.status = 'skipped';
              } else {
                if (conflict) reservedFolder = await reserveImportFolder(root, name);
                const folder = reservedFolder ?? root;
                const before = new Set(reservedFolder ? [] : existing.map(entry => pathKey(path.join(root, entry.name))));
                const friendlyName = await importFile(item.filePath, folder);
                next.importedDirPath = await findImportedProject(folder, before, friendlyName || name);
                // Record the new directory before post-processing so that a failed retry can resume there.
                Object.assign(item, next);
                delete item.importedAt;
                delete item.lastError;
                await saveManifest(manifest);
              }
            }
            if (next.importedDirPath) {
              const dir = next.importedDirPath;
              const importedAt = new Date().toISOString();
              result.importedDirPath = dir;
              result.copiedAgentDir = options.copyLegacyAgentDir !== false && await migrateAgentAssets(item, dir, importedAt);
              result.gitInitialized = options.initGit !== false &&
                (await initProjectGit(dir, 'chore: migrate from EasyEDA Pro online project')).initialized;
              next.status = 'imported';
              next.importedAt = importedAt;
            }
          } catch (error) {
            if (reservedFolder && !next.importedDirPath) await fs.rmdir(reservedFolder).catch(() => {});
            next.lastError = errorMessage(error);
            Object.assign(result, { ok: false, status: 'failed', error: next.lastError });
          }
          manifest[manifest.indexOf(item)] = next;
          await saveManifest(manifest);
        });
        const { jobId, results, total, succeeded, skipped, failed } = job;
        return { jobId, results, summary: { total, succeeded, skipped, failed }, manifest };
      });
    },

    clearStaging({ ids, clearAll }: { ids?: string[]; clearAll?: boolean }) {
      return exclusive(async () => {
        const manifest = await readManifest();
        const requested = new Set(ids);
        const remaining = manifest.filter(item => !clearAll && !requested.has(item.id));
        const remainingPaths = new Set(remaining.map(item => pathKey(item.filePath)));
        const exports = manifest.filter(item => (clearAll || requested.has(item.id)) && isManagedExport(item)
          && !remainingPaths.has(pathKey(item.filePath)));
        const removeFiles = exports.length > 0 && await checkManagedFilesDir();
        if (removeFiles) {
          for (const item of exports) await missingAsNull(fs.unlink(item.filePath));
        }
        if (remaining.length !== manifest.length) await saveManifest(remaining);
        // Merge sessions belong to the staging items that created them. A finished
        // merge keeps its record; only unfinished sessions are dropped with their item.
        if (clearAll) {
          await merge.clearAll();
        } else {
          const keptIds = new Set(remaining.map(item => item.id));
          for (const session of await merge.listSessions()) {
            if (keptIds.has(session.itemId) || session.status === 'merged') continue;
            await merge.abort(session.id);
          }
        }
        return { manifest: remaining, mergeSessions: await merge.listSessions() };
      });
    },

    merge,
  };
}
