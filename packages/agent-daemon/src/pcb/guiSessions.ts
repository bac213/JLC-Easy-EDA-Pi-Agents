import fs from 'node:fs';
import path from 'node:path';
import type { CliSessionInfo } from '../bridge/cliTransport.js';

export interface PcbGuiCli {
  callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
}

export interface PcbGuiSessionEntry {
  id: string;
  title: string;
}

export interface ResolvePcbGuiSessionOptions {
  preferredSession?: string;
  workspaceDir?: string;
  projectUuid?: string;
  projectName?: string;
}

interface CachedSessionProject {
  uuid: string;
  name: string;
  probedAt: number;
}

const SESSION_PROJECT_CACHE_TTL_MS = 20_000;
const sessionProjectCache = new Map<string, CachedSessionProject>();
const HEX_PROJECT_ID_RE = /^[0-9a-f]{32,64}$/i;

function normalizeProjectName(raw?: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase();
}

function readWorkspaceProjectHint(workspaceDir?: string): { uuid?: string; name?: string } {
  if (!workspaceDir?.trim()) return {};
  const dir = workspaceDir.trim();
  try {
    const metaPath = path.join(dir, '.eda-project.json');
    if (fs.existsSync(metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        uuid?: unknown;
        projectUuid?: unknown;
        name?: unknown;
        friendlyName?: unknown;
      };
      const uuid =
        typeof parsed?.uuid === 'string' && parsed.uuid.trim()
          ? parsed.uuid.trim()
          : typeof parsed?.projectUuid === 'string' && parsed.projectUuid.trim()
            ? parsed.projectUuid.trim()
            : undefined;
      const name =
        typeof parsed?.name === 'string' && parsed.name.trim()
          ? parsed.name.trim()
          : typeof parsed?.friendlyName === 'string' && parsed.friendlyName.trim()
            ? parsed.friendlyName.trim()
            : undefined;
      if (uuid || name) return { uuid, name };
    }
  } catch {
    // ignore malformed or unreadable .eda-project.json
  }
  const base = path.basename(dir);
  if (HEX_PROJECT_ID_RE.test(base)) {
    return { uuid: base };
  }
  return {};
}

async function probeSessionProjectInfo(
  cli: PcbGuiCli,
  sessionId: string,
): Promise<CachedSessionProject | null> {
  const cached = sessionProjectCache.get(sessionId);
  if (cached && Date.now() - cached.probedAt < SESSION_PROJECT_CACHE_TTL_MS) {
    return cached;
  }
  try {
    const res = (await cli.callCliCommand(
      'invoke',
      {
        session: sessionId,
        code: `
          const info = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
          return info ? { uuid: String(info.uuid || ''), name: String(info.friendlyName || info.name || '') } : null;
        `,
        timeout: 3500,
      },
      4000,
    )) as { uuid?: unknown; name?: unknown } | null;
    if (!res || typeof res !== 'object') return null;
    const entry: CachedSessionProject = {
      uuid: typeof res.uuid === 'string' ? res.uuid.trim() : '',
      name: typeof res.name === 'string' ? res.name.trim() : '',
      probedAt: Date.now(),
    };
    if (entry.uuid || entry.name) {
      sessionProjectCache.set(sessionId, entry);
    }
    return entry;
  } catch {
    return null;
  }
}

/** Clear in-memory session-to-project cache (used by tests). */
export function clearPcbGuiSessionCache(): void {
  sessionProjectCache.clear();
}

/**
 * List live non-headless EasyEDA Pro GUI sessions available for PCB operations.
 */
export async function listPcbGuiSessions(cli: PcbGuiCli): Promise<PcbGuiSessionEntry[]> {
  const list = (await cli.callCliCommand('session.list', {}, 6000)) as CliSessionInfo[];
  return list
    .filter((s) => s.status === 'alive' && s.headless === false && s.sessionId)
    .map((s) => ({ id: s.sessionId, title: s.title || 'JLCEDA Pro' }));
}

/**
 * Resolve a single target EasyEDA Pro GUI window:
 * 1. Explicit `preferredSession` always wins (must be alive).
 * 2. Single alive window returns immediately with 0 extra RPCs.
 * 3. Multiple alive windows automatically match against current workspace's `.eda-project.json`
 *    (`projectUuid` / `projectName`) by probing each window's open project in parallel (cached 20s).
 *    Returns `undefined` only when zero or multiple windows still remain ambiguous.
 */
export async function resolvePcbGuiSession(
  cli: PcbGuiCli,
  opts: ResolvePcbGuiSessionOptions = {},
): Promise<{
  picked?: PcbGuiSessionEntry;
  alive: PcbGuiSessionEntry[];
  matchedBy?: 'explicit' | 'single' | 'project_uuid' | 'project_name' | 'title';
}> {
  const alive = await listPcbGuiSessions(cli);
  const preferred = opts.preferredSession?.trim();
  if (preferred) {
    const found = alive.find((s) => s.id === preferred);
    return { picked: found, alive, ...(found ? { matchedBy: 'explicit' as const } : {}) };
  }
  if (alive.length === 1) {
    return { picked: alive[0], alive, matchedBy: 'single' };
  }
  if (alive.length === 0) {
    return { alive };
  }

  const wsHint = readWorkspaceProjectHint(opts.workspaceDir);
  const targetUuid = (opts.projectUuid?.trim() || wsHint.uuid || '').toLowerCase();
  const targetName = normalizeProjectName(opts.projectName || wsHint.name);
  if (!targetUuid && !targetName) {
    return { alive };
  }

  // Probe live open projects across all alive windows in parallel (cached per sessionId)
  const probed = await Promise.all(
    alive.map(async (s) => ({
      session: s,
      info: await probeSessionProjectInfo(cli, s.id),
    })),
  );

  if (targetUuid) {
    const uuidMatches = probed.filter(
      (p) => p.info?.uuid && p.info.uuid.toLowerCase() === targetUuid,
    );
    if (uuidMatches.length === 1) {
      return { picked: uuidMatches[0].session, alive, matchedBy: 'project_uuid' };
    }
  }

  if (targetName) {
    const nameMatches = probed.filter(
      (p) => p.info?.name && normalizeProjectName(p.info.name) === targetName,
    );
    if (nameMatches.length === 1) {
      return { picked: nameMatches[0].session, alive, matchedBy: 'project_name' };
    }
    const titleMatches = alive.filter((s) => normalizeProjectName(s.title).includes(targetName));
    if (titleMatches.length === 1) {
      return { picked: titleMatches[0], alive, matchedBy: 'title' };
    }
  }

  return { alive };
}
