import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EdaBridge } from './edaBridge.js';

type RunMode = 'online' | 'half_offline' | 'offline' | 'unknown';
type EnvironmentBridge = Pick<EdaBridge, 'getTransportInfo' | 'callEda' | 'probeCliNow'>;

interface ConfigPaths {
  configFile: string | null;
  APP_PROJECT_DIR: string[];
  ONLINE_BACKUP_DIR: string | null;
  LIB_DIR: string[];
  TMP_BACKUP_DIR: string | null;
}

interface LocalProject {
  name: string;
  dirPath: string;
  indexPath: string;
  hasGit: boolean;
  hasAgentDir: boolean;
  hasPcb: boolean;
  hasSch: boolean;
  updatedAt: string;
}

interface OnlineBackup {
  name: string;
  dirPath: string;
  zipPath: string;
  updatedAt: string;
}

const CACHE_TTL_MS = 10_000;

function resolvePath(value: string, base: string, home: string): string {
  if (value === '~') return home;
  return /^~[\\/]/.test(value) ? path.resolve(home, value.slice(2)) : path.resolve(base, value);
}

function configMode(type: unknown): RunMode {
  const mode = typeof type === 'string' ? type.trim().toLowerCase().replace(/[-\s]+/g, '_') : '';
  if (mode === 'halfoffline') return 'half_offline';
  if (mode === 'online' || mode === 'half_offline' || mode === 'offline') return mode;
  return 'unknown';
}

async function readEntries(dir: string) {
  return fs.readdir(dir, { withFileTypes: true }).catch(() => []);
}

async function readConfig(
  platform: NodeJS.Platform,
  home: string,
  override: string | undefined,
) {
  const documents = path.join(home, 'Documents', 'LCEDA-Pro');
  const candidates = override?.trim()
    ? [resolvePath(override.trim(), process.cwd(), home)]
    : platform === 'linux'
      ? [documents, path.join(home, '.config', 'lceda-pro')]
      : [documents];

  let dataDir: string | null = override?.trim() ? candidates[0] : null;
  let configFile: string | null = null;
  let config: Record<string, unknown> = {};
  for (const candidate of candidates) {
    const file = path.join(candidate, 'config.json');
    const raw = await fs.readFile(file, 'utf8').catch(() => null);
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          config = parsed as Record<string, unknown>;
          configFile = file;
          dataDir = candidate;
          break;
        }
      } catch {
        // An incomplete config write should not prevent directory discovery.
      }
    }
    if (!dataDir && (await fs.stat(candidate).catch(() => null))?.isDirectory()) {
      dataDir = candidate;
    }
  }

  const paths = (value: unknown, fallback: string): string[] => {
    if (!dataDir) return [];
    const base = dataDir;
    const entries = Array.isArray(value) ? value : [value ?? fallback];
    return [...new Set(entries.flatMap((entry: unknown) =>
      typeof entry === 'string' && entry.trim() ? [resolvePath(entry.trim(), base, home)] : [],
    ))];
  };

  const configPaths: ConfigPaths = {
    configFile,
    APP_PROJECT_DIR: paths(config.APP_PROJECT_DIR, 'projects'),
    ONLINE_BACKUP_DIR: paths(config.ONLINE_BACKUP_DIR, 'online-projects-backup')[0] ?? null,
    LIB_DIR: paths(config.LIB_DIR, 'libraries'),
    TMP_BACKUP_DIR: paths(config.TMP_BACKUP_DIR, 'projects-recovery')[0] ?? null,
  };
  return { dataDir, configPaths, mode: configMode(config.type) };
}

async function scanProjects(roots: string[]): Promise<LocalProject[]> {
  const seen = new Set<string>();
  const projects: LocalProject[] = [];
  const visit = async (dirPath: string, isRoot = false): Promise<void> => {
    const key = process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
    if (seen.has(key)) return;
    seen.add(key);
    const entries = await readEntries(dirPath);
    const indexes = entries
      .filter(entry => entry.isFile() && /\.eprj3$/i.test(entry.name))
      .map(entry => entry.name)
      .sort();
    const folderName = path.basename(dirPath).replace(/\.eprj3$/i, '');
    const index = isRoot && !/\.eprj3$/i.test(dirPath) ? undefined
      : indexes.find(name => name.toLowerCase() === folderName.toLowerCase() + '.eprj3') ?? indexes[0];

    if (!index) {
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          await visit(path.join(dirPath, entry.name));
        }
      }
      return;
    }

    const indexPath = path.join(dirPath, index);
    const indexStat = await fs.stat(indexPath).catch(() => null);
    if (!indexStat) return;
    const project: LocalProject = {
      name: index.slice(0, -'.eprj3'.length),
      dirPath,
      indexPath,
      hasGit: entries.some(entry => entry.name === '.git' && (entry.isDirectory() || entry.isFile())),
      hasAgentDir: entries.some(entry => entry.name === '.eda-agent' && entry.isDirectory()),
      hasPcb: false,
      hasSch: false,
      updatedAt: indexStat.mtime.toISOString(),
    };
    let updated = indexStat.mtimeMs;
    const scanSources = async (dir: string, children: Awaited<ReturnType<typeof readEntries>>) => {
      for (const entry of children) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          await scanSources(entryPath, await readEntries(entryPath));
        } else if (entry.isFile() && /\.(epcb2?|esch2?)$/i.test(entry.name)) {
          if (/\.epcb2?$/i.test(entry.name)) project.hasPcb = true;
          else project.hasSch = true;
          const stat = await fs.stat(entryPath).catch(() => null);
          if (stat) updated = Math.max(updated, stat.mtimeMs);
        }
      }
    };
    await scanSources(dirPath, entries);
    project.updatedAt = new Date(updated).toISOString();
    projects.push(project);
  };

  for (const root of roots) await visit(root, true);
  return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.dirPath.localeCompare(b.dirPath));
}

async function scanOnlineBackups(root: string | null): Promise<OnlineBackup[]> {
  if (!root) return [];
  const backups: OnlineBackup[] = [];
  for (const project of await readEntries(root)) {
    if (!project.isDirectory()) continue;
    const dirPath = path.join(root, project.name);
    let newest: { zipPath: string; mtimeMs: number } | undefined;
    for (const entry of await readEntries(dirPath)) {
      if (!entry.isFile() || !/\.zip$/i.test(entry.name)) continue;
      const zipPath = path.join(dirPath, entry.name);
      const stat = await fs.stat(zipPath).catch(() => null);
      if (stat && (!newest || stat.mtimeMs > newest.mtimeMs
        || (stat.mtimeMs === newest.mtimeMs && zipPath > newest.zipPath))) {
        newest = { zipPath, mtimeMs: stat.mtimeMs };
      }
    }
    if (newest) backups.push({
      name: project.name,
      dirPath,
      zipPath: newest.zipPath,
      updatedAt: new Date(newest.mtimeMs).toISOString(),
    });
  }
  return backups.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.dirPath.localeCompare(b.dirPath));
}

async function readLiveMode(bridge: EnvironmentBridge) {
  // The native CLI mode query can report OFFLINE for a live online editor.
  const [online, halfOffline, offline, version] = await Promise.all(
    ['isOnlineMode', 'isHalfOfflineMode', 'isOfflineMode', 'getEditorCurrentVersion']
      .map(method => bridge.callEda('sys_Environment.' + method, [], 5000).catch(() => null)),
  );
  const modes: RunMode[] = [];
  if (online === true) modes.push('online');
  if (halfOffline === true) modes.push('half_offline');
  if (offline === true) modes.push('offline');
  return {
    runMode: modes.length === 1 ? modes[0] : 'unknown' as const,
    editorVersion: typeof version === 'string' && version.trim() ? version.trim() : null,
  };
}

export function createEdaEnvironment(
  bridge: EnvironmentBridge,
  options: { platform?: NodeJS.Platform; homeDir?: string; dataDir?: string } = {},
) {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? ((platform === 'win32' && process.env.USERPROFILE) || os.homedir());
  const readDisk = async () => {
    const { dataDir, configPaths, mode } = await readConfig(
      platform, home, options.dataDir ?? process.env.LCEDA_PRO_DATA_DIR,
    );
    const [localEprj3Projects, onlineBackups] = await Promise.all([
      scanProjects(configPaths.APP_PROJECT_DIR),
      scanOnlineBackups(configPaths.ONLINE_BACKUP_DIR),
    ]);
    return { dataDir, configPaths, mode, localEprj3Projects, onlineBackups };
  };
  let diskCache: { data: Awaited<ReturnType<typeof readDisk>>; at: number } | undefined;
  let readingDisk: ReturnType<typeof readDisk> | undefined;

  return async (refresh = false, { diskOnly = false } = {}) => {
    if (!readingDisk && (refresh || !diskCache || Date.now() - diskCache.at >= CACHE_TTL_MS)) {
      readingDisk = readDisk().then(data => {
        diskCache = { data, at: Date.now() };
        return data;
      }).finally(() => { readingDisk = undefined; });
    }
    const disk = readingDisk ?? diskCache!.data;
    if (refresh && !diskOnly) await bridge.probeCliNow(true).catch(() => false);
    const active = !diskOnly && bridge.getTransportInfo().activeTransport === 'cli';
    const [diskResult, liveResult] = await Promise.all([disk, active ? readLiveMode(bridge) : null]);
    const transport = bridge.getTransportInfo();
    const lostSession = liveResult?.runMode === 'unknown' && transport.activeTransport !== 'cli';
    const live = lostSession ? null : liveResult;
    const { mode, ...files } = diskResult;
    return {
      ok: true as const,
      platform,
      cli: transport.cli,
      runMode: live ? live.runMode : mode,
      runModeSource: live ? 'sys_Environment' : mode !== 'unknown' ? 'config' : 'unknown',
      editorVersion: live?.editorVersion ?? null,
      ...files,
    };
  };
}
