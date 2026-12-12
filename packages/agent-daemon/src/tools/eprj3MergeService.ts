import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { computeEdaFileDiff, parseEdaSourceRecords, readEprj3Tree } from './eprj3SemanticService.js';
import { createCheckpoint, isEprj3ProjectDir } from './eprj3WorkspaceService.js';

/**
 * File-level merge of an incoming `.eprj3` project into a same-named local one
 * (M2-B).
 *
 * The incoming project is imported into an isolated folder, compared file by
 * file, and only the files the user picks are written into the local project.
 * Every write is backed up first, the merged result passes a gate, and the
 * whole thing is committed to Git so it can be reverted.
 */

export type MergeChoice = 'local' | 'incoming';
export type MergeSessionStatus = 'ready' | 'applying' | 'merged' | 'failed' | 'aborted';
export type MergeFileStatus = 'only-local' | 'only-incoming' | 'changed' | 'identical';
export type MergeFileType = 'sch' | 'pcb' | 'panel' | 'eprj3' | 'ecfg' | 'other';

export interface MergeSession {
  id: string;
  itemId: string;
  name: string;
  source: string;
  localDir: string;
  incomingDir: string;
  createdAt: string;
  status: MergeSessionStatus;
  updatedAt?: string;
  commitHash?: string | null;
  applied?: string[];
  gate?: 'format-validate' | 'structural';
  gateNote?: string;
  lastError?: string;
}

export interface MergeFileEntry {
  relPath: string;
  fileType: MergeFileType;
  status: MergeFileStatus;
  /** Only save-round-trip metadata differs — treated as identical. */
  noiseOnly: boolean;
  localSize: number | null;
  incomingSize: number | null;
  semanticSummary: { added: number; removed: number; moved: number; modified: number; noiseFilteredCount: number } | null;
}

export interface MergeBridge {
  callCliCommand?: (commandPath: string, input?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}

type JsonObject = Record<string, unknown>;

const MERGE_FILE_RE = /^(?:[^/]+\.eprj3|sch\/.+\.esch2|sch\/.+\.ecfg|pcb\/.+\.epcb2|panel\/.+\.epan2)$/i;
const DRAWING_RE = /\.(esch2|epcb2|epan2)$/i;
const ROOT_INDEX_RE = /^[^/]+\.eprj3$/i;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.tmp', '.eda-agent']);
const MAX_FILES = 500;
const STATUS_ORDER: Record<MergeFileStatus, number> = { changed: 0, 'only-incoming': 1, 'only-local': 2, identical: 3 };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function decode(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gbk').decode(bytes);
  }
}

function fileTypeOf(relPath: string): MergeFileType {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.esch2')) return 'sch';
  if (lower.endsWith('.epcb2')) return 'pcb';
  if (lower.endsWith('.epan2')) return 'panel';
  if (lower.endsWith('.eprj3')) return 'eprj3';
  if (lower.endsWith('.ecfg')) return 'ecfg';
  return 'other';
}

/** Files of one side that take part in the merge. */
async function scanSide(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (relDir: string): Promise<void> => {
    const absDir = relDir ? path.join(dir, relDir) : dir;
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
    for (const entry of entries) {
      const relPath = relDir ? relDir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
        await walk(relPath);
      } else if (entry.isFile() && MERGE_FILE_RE.test(relPath)) {
        found.set(relPath, path.join(dir, relPath));
      }
    }
  };
  await walk('');
  return found;
}

/** Read one whitelisted file, refusing anything that resolves outside the project. */
async function readSideBytes(dir: string, relPath: string): Promise<Buffer | null> {
  if (!MERGE_FILE_RE.test(relPath)) throw new TypeError('relPath 不在合并白名单内');
  const root = await fs.realpath(dir);
  const real = await fs.realpath(path.join(root, relPath)).catch(() => null);
  if (!real) return null;
  const relative = path.relative(root, real);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new TypeError('relPath 指向工程目录外的文件');
  }
  if (!(await fs.lstat(real)).isFile()) return null;
  return fs.readFile(real);
}

async function writeFileAtomic(file: string, bytes: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, bytes, { flag: 'wx' });
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
        await fs.rm(temp, { force: true });
        throw error;
      }
      // A client holding the file open makes Windows refuse the rename briefly.
      await delay(50 * (attempt + 1));
    }
  }
}

function classify(relPath: string, local: Buffer | null, incoming: Buffer | null): MergeFileEntry {
  const base = {
    relPath,
    fileType: fileTypeOf(relPath),
    noiseOnly: false,
    localSize: local?.length ?? null,
    incomingSize: incoming?.length ?? null,
    semanticSummary: null as MergeFileEntry['semanticSummary'],
  };
  if (local && incoming) {
    if (local.equals(incoming)) return { ...base, status: 'identical' };
    if (DRAWING_RE.test(relPath)) {
      const diff = computeEdaFileDiff(decode(local), decode(incoming), relPath);
      const summary = {
        added: diff.summary.added,
        removed: diff.summary.removed,
        moved: diff.summary.moved,
        modified: diff.summary.modified,
        noiseFilteredCount: diff.summary.noiseFilteredCount,
      };
      if (diff.kind === 'eda-semantic') {
        const substantive = summary.added + summary.removed + summary.moved + summary.modified > 0;
        if (!substantive) {
          return { ...base, status: 'identical', noiseOnly: summary.noiseFilteredCount > 0, semanticSummary: summary };
        }
        return { ...base, status: 'changed', semanticSummary: summary };
      }
    }
    return { ...base, status: 'changed' };
  }
  if (local) return { ...base, status: 'only-local' };
  if (incoming) return { ...base, status: 'only-incoming' };
  throw new Error('无法比较 ' + relPath);
}

async function compareSession(session: MergeSession, limit: number) {
  const [localFiles, incomingFiles] = await Promise.all([
    scanSide(session.localDir),
    scanSide(session.incomingDir),
  ]);
  const relPaths = [...new Set([...localFiles.keys(), ...incomingFiles.keys()])]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const files: MergeFileEntry[] = [];
  for (const relPath of relPaths) {
    const [local, incoming] = await Promise.all([
      localFiles.has(relPath) ? readSideBytes(session.localDir, relPath) : Promise.resolve(null),
      incomingFiles.has(relPath) ? readSideBytes(session.incomingDir, relPath) : Promise.resolve(null),
    ]);
    files.push(classify(relPath, local, incoming));
  }
  const counts = { changed: 0, onlyLocal: 0, onlyIncoming: 0, identical: 0 };
  for (const file of files) {
    if (file.status === 'changed') counts.changed++;
    else if (file.status === 'only-local') counts.onlyLocal++;
    else if (file.status === 'only-incoming') counts.onlyIncoming++;
    else counts.identical++;
  }
  files.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    || a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' }));
  const truncated = limit > 0 && files.length > limit;
  return { files: truncated ? files.slice(0, limit) : files, counts, truncated, total: files.length };
}

/* ── index merge ───────────────────────────────────────────────────── */

type TreeNode = { relPath: string; exists: boolean; kind: 'sheet' | 'pcb' | 'panel' };
type TreeMaps = { byUuid: Map<string, TreeNode>; byRelPath: Map<string, string> };

function treeMaps(tree: Awaited<ReturnType<typeof readEprj3Tree>>): TreeMaps {
  const byUuid = new Map<string, TreeNode>();
  const byRelPath = new Map<string, string>();
  const add = (node: { uuid: string; relPath: string; exists: boolean }, kind: TreeNode['kind']) => {
    byUuid.set(node.uuid, { relPath: node.relPath, exists: node.exists, kind });
    if (node.exists) byRelPath.set(node.relPath, node.uuid);
  };
  for (const board of tree.boards) {
    for (const schematic of board.schematics) for (const sheet of schematic.sheets) add(sheet, 'sheet');
    for (const pcb of board.pcbs) add(pcb, 'pcb');
  }
  for (const schematic of tree.orphanSchematics) for (const sheet of schematic.sheets) add(sheet, 'sheet');
  for (const pcb of tree.orphanPcbs) add(pcb, 'pcb');
  for (const panel of tree.panels) add(panel, 'panel');
  return { byUuid, byRelPath };
}

type IndexEntry = { uuid: string; data: JsonObject; key: string | null };

function entriesOf(value: unknown): IndexEntry[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const data = asObject(item);
      const uuid = typeof data?.uuid === 'string' && data.uuid.trim() ? data.uuid : null;
      return data && uuid ? [{ uuid, data, key: null }] : [];
    });
  }
  const object = asObject(value);
  if (!object) return [];
  return Object.entries(object).flatMap(([key, item]) => {
    const data = asObject(item);
    if (!data) return [];
    const uuid = typeof data.uuid === 'string' && data.uuid.trim() ? data.uuid : key;
    return [{ uuid, data, key }];
  });
}

function rebuild(original: unknown, fallback: unknown, entries: IndexEntry[]): unknown {
  if (Array.isArray(original) || (original === undefined && Array.isArray(fallback))) {
    return entries.map(entry => entry.data);
  }
  const object: JsonObject = {};
  for (const entry of entries) object[entry.key ?? entry.uuid] = entry.data;
  return object;
}

function refOf(data: JsonObject, keys: string[]): string | null {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Union the two `.eprj3` indexes by uuid, following the file-level decisions:
 * a file taken from the incoming side brings its entry, a kept file keeps the
 * local one, and entries pointing at missing files are dropped.
 */
function mergeEprj3Index(input: {
  localIndex: JsonObject;
  incomingIndex: JsonObject;
  localMaps: TreeMaps;
  incomingMaps: TreeMaps;
  taken: Set<string>;
}): { index: JsonObject; changed: boolean; dropped: number } {
  const localProfile = asObject(input.localIndex.profile) ?? {};
  const incomingProfile = asObject(input.incomingIndex.profile) ?? {};
  const conflicts: string[] = [];
  let dropped = 0;

  const fileSections = ['sheets', 'pcbs', 'panels'] as const;
  const mergedSections = new Map<string, Map<string, IndexEntry>>();
  for (const section of fileSections) {
    const merged = new Map<string, IndexEntry>();
    for (const entry of entriesOf(localProfile[section])) {
      const node = input.localMaps.byUuid.get(entry.uuid);
      if (node && !node.exists) {
        dropped++;
        continue;
      }
      if (node && input.taken.has(node.relPath)) continue; // replaced by the incoming entry
      merged.set(entry.uuid, entry);
    }
    for (const entry of entriesOf(incomingProfile[section])) {
      const node = input.incomingMaps.byUuid.get(entry.uuid);
      if (!node || !node.exists || !input.taken.has(node.relPath)) continue;
      if (merged.has(entry.uuid)) {
        const localNode = input.localMaps.byUuid.get(entry.uuid);
        if (localNode && localNode.relPath !== node.relPath) {
          conflicts.push(entry.uuid + '（本地 ' + localNode.relPath + ' / 新版 ' + node.relPath + '）');
        }
        continue;
      }
      merged.set(entry.uuid, entry);
    }
    mergedSections.set(section, merged);
  }

  const schematics = new Map(entriesOf(localProfile.schematics).map(entry => [entry.uuid, entry]));
  const boards = new Map(entriesOf(localProfile.boards).map(entry => [entry.uuid, entry]));
  const incomingSchematics = new Map(entriesOf(incomingProfile.schematics).map(entry => [entry.uuid, entry]));
  const incomingBoards = new Map(entriesOf(incomingProfile.boards).map(entry => [entry.uuid, entry]));

  const ensureBoard = (data: JsonObject) => {
    const boardUuid = refOf(data, ['board', 'board_uuid']);
    if (!boardUuid || boards.has(boardUuid)) return;
    const incoming = incomingBoards.get(boardUuid);
    if (incoming) boards.set(boardUuid, incoming);
  };
  for (const section of fileSections) {
    for (const entry of mergedSections.get(section)!.values()) {
      if (section === 'sheets') {
        const schematicUuid = refOf(entry.data, ['schematic_uuid', 'schematicUuid', 'schematic']);
        if (schematicUuid && !schematics.has(schematicUuid)) {
          const incoming = incomingSchematics.get(schematicUuid);
          if (incoming) schematics.set(schematicUuid, incoming);
        }
      }
      ensureBoard(entry.data);
    }
  }
  for (const entry of schematics.values()) ensureBoard(entry.data);

  const profile: JsonObject = { ...localProfile };
  for (const section of fileSections) {
    if (localProfile[section] === undefined && incomingProfile[section] === undefined) continue;
    profile[section] = rebuild(localProfile[section], incomingProfile[section], [...mergedSections.get(section)!.values()]);
  }
  if (localProfile.schematics !== undefined || incomingProfile.schematics !== undefined) {
    profile.schematics = rebuild(localProfile.schematics, incomingProfile.schematics, [...schematics.values()]);
  }
  if (localProfile.boards !== undefined || incomingProfile.boards !== undefined) {
    profile.boards = rebuild(localProfile.boards, incomingProfile.boards, [...boards.values()]);
  }

  if (conflicts.length) {
    throw new TypeError('索引 uuid 冲突，需人工处理：' + conflicts.join('；'));
  }
  return {
    index: { ...input.localIndex, profile },
    changed: JSON.stringify(profile) !== JSON.stringify(localProfile),
    dropped,
  };
}

/* ── service ───────────────────────────────────────────────────────── */

export function createMergeService({
  stagingDir,
  bridge,
}: {
  stagingDir: string;
  bridge?: MergeBridge;
}) {
  const mergeRoot = path.join(stagingDir, 'merge');
  const sessionsPath = path.join(mergeRoot, 'merge-sessions.json');
  const busy = new Set<string>();

  async function readSessions(): Promise<MergeSession[]> {
    const raw = await fs.readFile(sessionsPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) throw new Error('合并会话清单格式错误');
    return data as MergeSession[];
  }

  async function saveSessions(sessions: MergeSession[]): Promise<void> {
    await fs.mkdir(mergeRoot, { recursive: true });
    const temp = sessionsPath + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify(sessions, null, 2) + '\n', { flag: 'wx' });
      await fs.rename(temp, sessionsPath);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  function requireSession(sessions: MergeSession[], id: string): MergeSession {
    const session = sessions.find(item => item.id === id);
    if (!session) throw new TypeError('未找到合并会话：' + id);
    return session;
  }

  async function isProjectOpenInClient(dir: string): Promise<boolean> {
    if (!bridge?.callCliCommand) return false;
    let list: unknown;
    try {
      list = await bridge.callCliCommand('session.list', {}, 6000);
    } catch {
      return false; // An unavailable probe must not block a merge.
    }
    if (!Array.isArray(list)) return false;
    const key = pathKey(dir);
    return list.some((item) => {
      const record = asObject(item);
      if (!record || record.status === 'dead') return false;
      const sessionPath = typeof record.path === 'string' ? record.path : '';
      return Boolean(sessionPath) && pathKey(sessionPath) === key;
    });
  }

  async function formatValidate(dir: string): Promise<{ gate: 'format-validate' | 'structural'; note?: string }> {
    if (!bridge?.callCliCommand) return { gate: 'structural', note: '未连接 EDA CLI，跳过 format validate' };
    try {
      await bridge.callCliCommand('format.validate', { path: dir }, 20000);
      return { gate: 'format-validate' };
    } catch (error) {
      // The command's input schema is not documented; an error cannot be told
      // apart from "unsupported", so the gate degrades and says so.
      return { gate: 'structural', note: 'format validate 不可用：' + errorMessage(error) };
    }
  }

  return {
    /** Folder the incoming project must be imported into for a new session. */
    async prepareSession() {
      const id = 'ms-' + randomUUID().replace(/-/g, '').slice(0, 10);
      const incomingDir = path.join(mergeRoot, id, 'incoming');
      await fs.mkdir(incomingDir, { recursive: true });
      return { id, incomingDir };
    },

    async createSession(input: {
      id: string;
      itemId: string;
      name: string;
      source: string;
      localDir: string;
      incomingDir: string;
    }): Promise<MergeSession> {
      const sessions = await readSessions();
      if (sessions.some(item => item.id === input.id)) throw new TypeError('合并会话已存在：' + input.id);
      if (!await isEprj3ProjectDir(input.localDir)) throw new TypeError('本地目录不是 .eprj3 工程');
      if (!await isEprj3ProjectDir(input.incomingDir)) throw new TypeError('新版目录不是 .eprj3 工程');
      const session: MergeSession = {
        id: input.id,
        itemId: input.itemId,
        name: input.name,
        source: input.source,
        localDir: await fs.realpath(input.localDir),
        incomingDir: await fs.realpath(input.incomingDir),
        createdAt: new Date().toISOString(),
        status: 'ready',
      };
      sessions.push(session);
      await saveSessions(sessions);
      return session;
    },

    async listSessions(): Promise<MergeSession[]> {
      const sessions = await readSessions();
      return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async getSession(sessionId: string): Promise<MergeSession> {
      return requireSession(await readSessions(), sessionId);
    },

    /** Four-state file comparison of one session. */
    async compare(sessionId: string) {
      const session = requireSession(await readSessions(), sessionId);
      const comparison = await compareSession(session, MAX_FILES);
      return {
        sessionId: session.id,
        name: session.name,
        status: session.status,
        localDir: session.localDir,
        incomingDir: session.incomingDir,
        files: comparison.files,
        counts: comparison.counts,
        total: comparison.total,
        truncated: comparison.truncated,
      };
    },

    /** Semantic diff of one file: local on the left, incoming on the right. */
    async fileDiff(sessionId: string, relPath: string) {
      const session = requireSession(await readSessions(), sessionId);
      const [local, incoming] = await Promise.all([
        readSideBytes(session.localDir, relPath),
        readSideBytes(session.incomingDir, relPath),
      ]);
      const entry = classify(relPath, local, incoming);
      return {
        relPath,
        status: entry.status,
        noiseOnly: entry.noiseOnly,
        localExists: local !== null,
        incomingExists: incoming !== null,
        diff: computeEdaFileDiff(local ? decode(local) : '', incoming ? decode(incoming) : '', relPath),
      };
    },

    /** One side's file content, for the offline viewer. */
    async readFile(sessionId: string, relPath: string, side: 'local' | 'incoming') {
      const session = requireSession(await readSessions(), sessionId);
      const dir = side === 'incoming' ? session.incomingDir : session.localDir;
      const bytes = await readSideBytes(dir, relPath);
      return {
        relPath,
        side,
        exists: bytes !== null,
        content: bytes ? decode(bytes) : null,
        size: bytes?.length ?? 0,
      };
    },

    async apply(
      sessionId: string,
      options: { choices?: Record<string, MergeChoice>; message?: string; force?: boolean } = {},
    ) {
      if (busy.has(sessionId)) throw new TypeError('该合并会话正在执行中');
      busy.add(sessionId);
      try {
        const sessions = await readSessions();
        const session = requireSession(sessions, sessionId);
        if (session.status !== 'ready' && session.status !== 'failed') {
          throw new TypeError('合并会话状态为 ' + session.status + '，无法应用');
        }

        const comparison = await compareSession(session, 0);
        const byRelPath = new Map(comparison.files.map(file => [file.relPath, file]));
        const choices = options.choices ?? {};
        for (const key of Object.keys(choices)) {
          if (!byRelPath.has(key)) throw new TypeError('合并选择指向未知文件：' + key);
        }
        const plan: string[] = [];
        for (const file of comparison.files) {
          // Only-local and identical files are never touched.
          if (file.status === 'only-local' || file.status === 'identical') continue;
          const choice = choices[file.relPath] ?? (file.status === 'only-incoming' ? 'incoming' : 'local');
          if (choice !== 'local' && choice !== 'incoming') {
            throw new TypeError('无效的合并选择：' + file.relPath);
          }
          if (choice === 'incoming') plan.push(file.relPath);
        }

        if (!options.force && await isProjectOpenInClient(session.localDir)) {
          throw new TypeError('本地工程正在嘉立创 EDA 中打开，请先关闭该工程后重试');
        }

        // Both sides are mapped before any write: the index merge needs the
        // paths each entry resolved to while the trees were still untouched.
        const [localTree, incomingTree] = await Promise.all([
          readEprj3Tree(session.localDir),
          readEprj3Tree(session.incomingDir),
        ]);
        const localMaps = treeMaps(localTree);
        const incomingMaps = treeMaps(incomingTree);
        const danglingBefore = new Set(
          [...localMaps.byUuid.values()].filter(node => !node.exists).map(node => node.relPath),
        );
        const indexRelPath = localTree.indexRelPath;
        const incomingIndexRelPath = incomingTree.indexRelPath;
        const [localIndexBytes, incomingIndexBytes] = await Promise.all([
          indexRelPath ? readSideBytes(session.localDir, indexRelPath) : Promise.resolve(null),
          incomingIndexRelPath ? readSideBytes(session.incomingDir, incomingIndexRelPath) : Promise.resolve(null),
        ]);

        const backupDir = path.join(mergeRoot, session.id, 'backup');
        const written: Array<{ relPath: string; existed: boolean }> = [];
        const backup = async (relPath: string): Promise<void> => {
          const before = await readSideBytes(session.localDir, relPath);
          if (before) {
            const file = path.join(backupDir, relPath);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, before);
          }
          written.push({ relPath, existed: before !== null });
        };
        const rollback = async (): Promise<void> => {
          for (const item of [...written].reverse()) {
            const target = path.join(session.localDir, item.relPath);
            if (!item.existed) {
              await fs.rm(target, { force: true });
              continue;
            }
            const bytes = await fs.readFile(path.join(backupDir, item.relPath)).catch(() => null);
            if (bytes) await writeFileAtomic(target, bytes);
          }
        };

        let indexUpdated = false;
        let droppedEntries = 0;
        let gate: 'format-validate' | 'structural' = 'structural';
        let gateNote: string | undefined;

        try {
          for (const relPath of plan) await backup(relPath);
          for (const relPath of plan) {
            const bytes = await readSideBytes(session.incomingDir, relPath);
            if (!bytes) throw new Error('新版缺少文件：' + relPath);
            await writeFileAtomic(path.join(session.localDir, relPath), bytes);
          }

          const indexTaken = Boolean(indexRelPath && plan.includes(indexRelPath));
          if (indexRelPath && !indexTaken && localIndexBytes && incomingIndexBytes) {
            const merged = mergeEprj3Index({
              localIndex: JSON.parse(decode(localIndexBytes)) as JsonObject,
              incomingIndex: JSON.parse(decode(incomingIndexBytes)) as JsonObject,
              localMaps,
              incomingMaps,
              taken: new Set(plan),
            });
            droppedEntries = merged.dropped;
            if (merged.changed) {
              await backup(indexRelPath);
              await writeFileAtomic(
                path.join(session.localDir, indexRelPath),
                Buffer.from(JSON.stringify(merged.index, null, 2) + '\n', 'utf8'),
              );
              indexUpdated = true;
            }
          }

          // Gate 1 — structure: every written drawing parses and the index
          // references no file that the merge left missing.
          for (const relPath of plan) {
            if (!DRAWING_RE.test(relPath)) continue;
            const bytes = await readSideBytes(session.localDir, relPath);
            const text = bytes ? decode(bytes) : '';
            if (text.trim() && parseEdaSourceRecords(text).length === 0) {
              throw new Error('合并后的图纸无法解析：' + relPath);
            }
          }
          const mergedTree = await readEprj3Tree(session.localDir);
          for (const node of treeMaps(mergedTree).byUuid.values()) {
            if (node.exists || danglingBefore.has(node.relPath)) continue;
            throw new Error('合并后索引指向不存在的文件：' + node.relPath);
          }

          // Gate 2 — the client's own validator, when it can be reached.
          const validated = await formatValidate(session.localDir);
          gate = validated.gate;
          gateNote = validated.note;
        } catch (error) {
          await rollback();
          session.status = 'failed';
          session.lastError = errorMessage(error);
          session.updatedAt = new Date().toISOString();
          await saveSessions(sessions);
          throw error;
        }

        const checkpoint = await createCheckpoint(session.localDir, {
          message: options.message?.trim() || 'merge: ' + session.name + ' ← ' + session.source + '（文件级合并）',
          includeSessionDigest: false,
        });

        session.status = 'merged';
        session.commitHash = checkpoint.commitHash;
        session.applied = plan;
        session.gate = gate;
        if (gateNote) session.gateNote = gateNote;
        delete session.lastError;
        session.updatedAt = new Date().toISOString();
        await saveSessions(sessions);

        let syncWarning: string | undefined;
        if (bridge?.callCliCommand) {
          try {
            await bridge.callCliCommand('open', { path: session.localDir }, 20000);
          } catch (error) {
            syncWarning = '已写入磁盘，但客户端热同步失败：' + errorMessage(error);
          }
        }

        return {
          session,
          applied: plan,
          commitHash: checkpoint.commitHash,
          committed: checkpoint.committed,
          gate,
          ...(gateNote ? { gateNote } : {}),
          indexUpdated,
          droppedEntries,
          ...(syncWarning ? { syncWarning } : {}),
        };
      } finally {
        busy.delete(sessionId);
      }
    },

    async abort(sessionId: string) {
      if (busy.has(sessionId)) throw new TypeError('该合并会话正在执行中');
      const sessions = await readSessions();
      const session = requireSession(sessions, sessionId);
      if (session.status === 'merged') throw new TypeError('合并会话已完成，无法放弃');
      await fs.rm(path.join(mergeRoot, session.id), { recursive: true, force: true });
      session.status = 'aborted';
      session.updatedAt = new Date().toISOString();
      await saveSessions(sessions);
      return { aborted: true, session };
    },

    /** Drop every session folder (staging cleanup). */
    async clearAll() {
      if (busy.size > 0) throw new TypeError('有合并会话正在执行中，无法清空');
      await fs.rm(mergeRoot, { recursive: true, force: true });
      return { cleared: true };
    },
  };
}

export type MergeService = ReturnType<typeof createMergeService>;
