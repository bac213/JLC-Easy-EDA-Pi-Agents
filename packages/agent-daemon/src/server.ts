import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DAEMON_VERSION,
  DEFAULT_PORT_END,
  DEFAULT_PORT_START,
  EEXT_RELATIVE_PATH,
  SHELL_VERSION,
  type StateSnapshotMsg,
  type UiToDaemonMessage,
} from '@eda-pi/protocol';
import { EdaBridge } from './bridge/edaBridge.js';
import { createEdaEnvironment } from './bridge/edaEnvironment.js';
import { PiRuntimeManager } from './runtime/piRuntime.js';
import { TaskGateScheduler } from './scheduler/taskGateScheduler.js';
import {
  buildEdaRpcHint,
  clearNetlistCache,
  createCanvasMutex,
  ensureOrCreateSchematicPage,
  ensureTargetSchematicPage,
  getComponentPins,
  getProjectOverview,
  getSchematicPageSummary,
  queryNetlist,
  renderSchematicPage,
  runDrcCheck,
} from './tools/edaInspectService.js';
import {
  connectSchematicNets,
  editSchematicPrimitives,
  placeSchematicComponents,
  type ConnectSchematicInput,
  type EditSchematicInput,
  type PlaceSchematicInput,
} from './tools/edaSchematicWriteService.js';
import {
  auditSchematic,
  tidySchematic,
  type AuditSchematicInput,
  type TidySchematicInput,
} from './tools/edaAuditTidyService.js';
import {
  analyzeImageWithVision,
  ocrDatasheetPages,
  testOcrConnection,
  testVisionConnection,
} from './tools/ocrVisionService.js';
import { fetchDatasheet, searchParts } from './tools/partsService.js';
import { unifiedWebSearch } from './tools/searchProvider.js';
import {
  readModuleArtifactSummary,
  readPlanFiles,
  savePlanFiles,
  setPlanTaskStatus,
  submitModuleArtifact,
} from './tools/workflowService.js';
import { getPartsMemoryService } from './tools/partsMemoryService.js';
import { getProjectGitHistory, getProjectSemanticDiff, readProjectFileAtRef } from './tools/eprj3GitService.js';
import { readEprj3Tree } from './tools/eprj3SemanticService.js';
import { createCheckpoint, initProjectGit, isEprj3ProjectDir } from './tools/eprj3WorkspaceService.js';
import {
  createWorktree,
  listWorktrees,
  mergeWorktree,
  removeWorktree,
  resolveWorktreeDir,
  scoreWorktree,
} from './tools/worktreeService.js';
import { createMigrationService } from './tools/migrationService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export interface DaemonOptions {
  workspaceDir: string;
  uiDistDir?: string;
  piAgentDir?: string;
  autoOpenBrowser?: boolean;
}

function requestObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('请求参数须为 JSON 对象');
  return value as Record<string, unknown>;
}

function requestString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`请提供有效的 ${field}`);
  return value;
}

function optionalRequestString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requestString(value, field);
}

function optionalRequestBoolean(value: unknown, field: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`${field} 须为布尔值`);
  return value;
}

function requestArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} 须为数组`);
  return value;
}

function requestIds(value: unknown): string[] | undefined {
  return value === undefined ? undefined : requestArray(value, 'ids').map(id => requestString(id, 'id'));
}

async function requestEprj3Dir(value: unknown): Promise<string> {
  const dir = path.resolve(requestString(value, 'projectDir'));
  if (!await isEprj3ProjectDir(dir)) throw new TypeError('projectDir 中未找到 .eprj3 工程索引');
  return dir;
}

const eprj3ReadRoutes = new Map<string, (dir: string, query: URLSearchParams) => Promise<object>>([
  ['/api/eda/eprj3/tree', dir => readEprj3Tree(dir)],
  ['/api/eda/eprj3/git/history', (dir, query) => getProjectGitHistory(dir, Number(query.get('limit') ?? 30))],
  ['/api/eda/eprj3/git/diff', (dir, query) => getProjectSemanticDiff(dir, {
    baseRef: query.get('baseRef') || undefined,
    headRef: query.get('headRef') || undefined,
    relPath: query.get('relPath') || undefined,
  })],
  ['/api/eda/eprj3/file', (dir, query) => readProjectFileAtRef(
    dir, requestString(query.get('relPath'), 'relPath'), query.get('ref') || undefined,
  )],
]);

export function openDefaultBrowser(url: string): void {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function resolveUiDistDir(explicit?: string): Promise<string> {
  if (explicit) return explicit;
  // 1. Standalone release layout: release/agent/dist -> ../web-ui
  const releaseUi = path.resolve(__dirname, '..', 'web-ui');
  try {
    await fs.access(path.join(releaseUi, 'index.html'));
    return releaseUi;
  } catch {
    // 2. Monorepo dev layout: packages/agent-daemon/dist -> ../../web-ui/dist
    return path.resolve(__dirname, '..', '..', 'web-ui', 'dist');
  }
}

export async function startDaemon(options: DaemonOptions): Promise<{ port: number }> {
  const uiDistDir = await resolveUiDistDir(options.uiDistDir);
  const piAgentDir =
    options.piAgentDir ??
    process.env.EDA_PI_HOME ??
    path.resolve(__dirname, '..', 'pi-home');

  const piRuntime = new PiRuntimeManager({
    workspaceDir: options.workspaceDir,
    agentDir: piAgentDir,
  });
  await piRuntime.ensureAgentDir();
  const withCanvasLock = createCanvasMutex();

  const scheduler = new TaskGateScheduler(options.workspaceDir);
  const uiClients = new Set<WebSocket>();

  const broadcastState = (): void => {
    const snapshot: StateSnapshotMsg = {
      type: 'state_snapshot',
      daemonVersion: DAEMON_VERSION,
      expectedShellVersion: SHELL_VERSION,
      needsShellUpdate: bridge.getNeedsShellUpdate(),
      eextRelativePath: EEXT_RELATIVE_PATH,
      edaContext: bridge.getContext(),
      plan: scheduler.getPlan(),
      sessions: scheduler.getSessions(),
    };
    const payload = JSON.stringify(snapshot);
    for (const client of uiClients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  };

  let boundPort = DEFAULT_PORT_START;

  const getTargetUiUrl = (): string =>
    process.env.EDA_UI_URL ?? `http://127.0.0.1:${boundPort}/`;

  const workspacesRoot = path.resolve(piAgentDir, '..', 'workspaces');
  await fs.mkdir(workspacesRoot, { recursive: true });

  type EdaTeamCategory = 'personal' | 'my_team' | 'joined';
  interface CachedProjectsPayload {
    ok: boolean;
    connected: boolean;
    workspaceName: string | null;
    currentProjectUuid: string | null;
    projects: Array<{
      uuid: string;
      name: string;
      shadowPath: string;
      isCurrent: boolean;
      teamCategory: EdaTeamCategory;
      teamName: string;
      teamUuid?: string;
    }>;
    error?: string;
  }

  let projectsCache: { data: CachedProjectsPayload; fetchedAt: number } | null = null;
  let projectsInFlight: Promise<CachedProjectsPayload> | null = null;
  const PROJECTS_CACHE_TTL_MS = 60_000;

  const fetchEdaProjects = async (force = false): Promise<CachedProjectsPayload> => {
    if (!bridge.getContext().connected) {
      await bridge.probeCliNow(true);
    }
    if (!bridge.getContext().connected) {
      projectsCache = null;
      return {
        ok: true,
        connected: false,
        workspaceName: null,
        currentProjectUuid: null,
        projects: [],
      };
    }

    if (
      !force &&
      projectsCache &&
      Date.now() - projectsCache.fetchedAt < PROJECTS_CACHE_TTL_MS
    ) {
      return projectsCache.data;
    }

    if (projectsInFlight) return projectsInFlight;

    projectsInFlight = (async (): Promise<CachedProjectsPayload> => {
      try {
        interface ProjectSeed {
          uuid: string;
          name?: string;
          teamCategory: EdaTeamCategory;
          teamName: string;
          teamUuid?: string;
        }
        const projectSeeds = new Map<string, ProjectSeed>();
        let workspaceName: string | null = null;
        let workspaceUuid: string | undefined;
        let currentProjectUuid: string | null = null;
        let currentProjectName: string | null = null;
        let usedWorkspaceTree = false;

        // Fast path (EasyEDA Pro V4.1.117+ CLI-recommended): single-call workspace tree.
        // Avoids legacy dmt_Team/dmt_Workspace calls that hang on the V4.1.128 Start Page.
        try {
          const tree = (await bridge.callEda(
            'dmt_Workspace.getWorkspaceTree',
            [],
            5000,
          )) as Record<string, unknown> | undefined;
          if (tree && typeof tree === 'object' && Array.isArray(tree.teams)) {
            usedWorkspaceTree = true;
            if (typeof tree.name === 'string' && tree.name.trim()) {
              workspaceName = tree.name.trim();
            }
            if (typeof tree.uuid === 'string' && tree.uuid.trim()) {
              workspaceUuid = tree.uuid.trim();
            }

            const collectProjectNode = (
              node: unknown,
              teamCategory: EdaTeamCategory,
              teamName: string,
              teamUuid?: string,
            ): void => {
              if (!node || typeof node !== 'object') return;
              const rec = node as Record<string, unknown>;
              const uuid = typeof rec.uuid === 'string' ? rec.uuid.trim() : '';
              if (!uuid || projectSeeds.has(uuid)) return;
              const friendlyName =
                (typeof rec.friendlyName === 'string' && rec.friendlyName.trim()) ||
                (typeof rec.name === 'string' && rec.name.trim()) ||
                undefined;
              projectSeeds.set(uuid, {
                uuid,
                name: friendlyName,
                teamCategory,
                teamName,
                teamUuid:
                  (typeof rec.teamUuid === 'string' && rec.teamUuid.trim()) || teamUuid,
              });
            };

            const walkFolder = (
              folder: unknown,
              teamCategory: EdaTeamCategory,
              teamName: string,
              teamUuid?: string,
            ): void => {
              if (!folder || typeof folder !== 'object') return;
              const rec = folder as Record<string, unknown>;
              if (Array.isArray(rec.projects)) {
                for (const p of rec.projects) {
                  collectProjectNode(p, teamCategory, teamName, teamUuid);
                }
              }
              if (Array.isArray(rec.folders)) {
                for (const sub of rec.folders) {
                  walkFolder(sub, teamCategory, teamName, teamUuid);
                }
              }
            };

            const teams = tree.teams as Array<Record<string, unknown>>;
            teams.forEach((team, idx) => {
              if (!team || typeof team !== 'object') return;
              const teamUuid = typeof team.uuid === 'string' ? team.uuid.trim() : undefined;
              const teamName =
                (typeof team.name === 'string' && team.name.trim()) ||
                (typeof team.friendlyName === 'string' && team.friendlyName.trim()) ||
                teamUuid ||
                'Personal';
              const isPersonal =
                team.isPersonal === true ||
                team.personal === true ||
                team.type === 1 ||
                team.teamType === 'personal' ||
                /^(personal|个人)$/i.test(teamName) ||
                idx === 0;
              const teamCategory: EdaTeamCategory = isPersonal ? 'personal' : 'my_team';
              if (Array.isArray(team.projects)) {
                for (const p of team.projects) {
                  collectProjectNode(p, teamCategory, teamName, teamUuid);
                }
              }
              if (Array.isArray(team.folders)) {
                for (const folder of team.folders) {
                  walkFolder(folder, teamCategory, teamName, teamUuid);
                }
              }
            });

            // Only query current project if an editor document is actually open (avoids Start Page hang)
            try {
              const curDoc = await bridge.callEda(
                'dmt_SelectControl.getCurrentDocumentInfo',
                [],
                2500,
              );
              if (curDoc && typeof curDoc === 'object') {
                const cur = (await bridge.callEda(
                  'dmt_Project.getCurrentProjectInfo',
                  [],
                  3500,
                )) as Record<string, unknown> | undefined;
                if (cur && typeof cur === 'object' && typeof cur.uuid === 'string') {
                  currentProjectUuid = cur.uuid;
                  currentProjectName =
                    typeof cur.friendlyName === 'string'
                      ? cur.friendlyName
                      : typeof cur.name === 'string'
                        ? cur.name
                        : cur.uuid;
                }
              }
            } catch {
              /* no open document on Start Page */
            }
          }
        } catch {
          /* fall back to legacy APIs on older EasyEDA Pro versions (< 4.1.117) */
        }

        if (!usedWorkspaceTree) {
          // Legacy fallback: parallelize initial workspace/current/teams queries
          const [wsRes, curRes, directRes, involvedRes] = await Promise.allSettled([
            bridge.callEda('dmt_Workspace.getCurrentWorkspaceInfo', [], 5000),
            bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000),
            bridge.callEda('dmt_Team.getAllTeamsInfo', [], 6000),
            bridge.callEda('dmt_Team.getAllInvolvedTeamInfo', [], 6000),
          ]);

          if (wsRes.status === 'fulfilled' && wsRes.value && typeof wsRes.value === 'object') {
            const wsInfo = wsRes.value as Record<string, unknown>;
            if (typeof wsInfo.name === 'string') workspaceName = wsInfo.name;
            if (typeof wsInfo.uuid === 'string') workspaceUuid = wsInfo.uuid;
          }

          if (curRes.status === 'fulfilled' && curRes.value && typeof curRes.value === 'object') {
            const cur = curRes.value as Record<string, unknown>;
            if (typeof cur.uuid === 'string') {
              currentProjectUuid = cur.uuid;
              currentProjectName =
                typeof cur.friendlyName === 'string'
                  ? cur.friendlyName
                  : typeof cur.name === 'string'
                    ? cur.name
                    : cur.uuid;
            }
          }

          const directTeams =
            directRes.status === 'fulfilled' && Array.isArray(directRes.value)
              ? (directRes.value as Array<Record<string, unknown>>)
              : [];
          const involvedTeams =
            involvedRes.status === 'fulfilled' && Array.isArray(involvedRes.value)
              ? (involvedRes.value as Array<Record<string, unknown>>)
              : [];

          const hasExplicitPersonal = directTeams.some(
            (t) =>
              t.isPersonal === true ||
              t.personal === true ||
              t.type === 1 ||
              t.teamType === 'personal',
          );

          const allTeamTasks: Array<{
            teamUuid: string;
            teamName: string;
            teamCategory: EdaTeamCategory;
          }> = [];

          directTeams.forEach((team, idx) => {
            const teamUuid = typeof team.uuid === 'string' ? team.uuid : undefined;
            if (!teamUuid) return;
            const teamName =
              (typeof team.name === 'string' && team.name) ||
              (typeof team.friendlyName === 'string' && team.friendlyName) ||
              teamUuid;
            const teamCategory: EdaTeamCategory = hasExplicitPersonal
              ? team.isPersonal === true ||
                team.personal === true ||
                team.type === 1 ||
                team.teamType === 'personal'
                ? 'personal'
                : 'my_team'
              : idx === 0
                ? 'personal'
                : 'my_team';
            allTeamTasks.push({ teamUuid, teamName, teamCategory });
          });

          for (const team of involvedTeams) {
            const teamUuid = typeof team.uuid === 'string' ? team.uuid : undefined;
            if (!teamUuid) continue;
            const teamName =
              (typeof team.name === 'string' && team.name) ||
              (typeof team.friendlyName === 'string' && team.friendlyName) ||
              teamUuid;
            allTeamTasks.push({ teamUuid, teamName, teamCategory: 'joined' });
          }

          // Query all teams' project UUIDs in parallel
          await Promise.allSettled(
            allTeamTasks.map(async (t) => {
              const rawUuids = await bridge.callEda(
                'dmt_Project.getAllProjectsUuid',
                workspaceUuid ? [t.teamUuid, undefined, workspaceUuid] : [t.teamUuid],
                8000,
              );
              if (Array.isArray(rawUuids)) {
                for (const u of rawUuids) {
                  if (typeof u === 'string' && !projectSeeds.has(u)) {
                    projectSeeds.set(u, {
                      uuid: u,
                      teamCategory: t.teamCategory,
                      teamName: t.teamName,
                      teamUuid: t.teamUuid,
                    });
                  }
                }
              }
            }),
          );
        }

        if (currentProjectUuid && !projectSeeds.has(currentProjectUuid)) {
          projectSeeds.set(currentProjectUuid, {
            uuid: currentProjectUuid,
            teamCategory: 'personal',
            teamName: workspaceName ?? 'Personal',
          });
        }

        if (projectSeeds.size === 0) {
          try {
            const rawUuids = await bridge.callEda('dmt_Project.getAllProjectsUuid', [], 8000);
            if (Array.isArray(rawUuids)) {
              for (const u of rawUuids) {
                if (typeof u === 'string' && !projectSeeds.has(u)) {
                  projectSeeds.set(u, {
                    uuid: u,
                    teamCategory: 'personal',
                    teamName: workspaceName ?? 'Personal',
                  });
                }
              }
            }
          } catch {
            /* ignore */
          }
        }

        const seeds = Array.from(projectSeeds.values()).slice(0, 80);
        const projects: CachedProjectsPayload['projects'] = [];

        const readCachedName = async (metaPath: string, uuid: string): Promise<string | null> => {
          try {
            const raw = JSON.parse(await fs.readFile(metaPath, 'utf-8')) as Record<string, unknown>;
            if (typeof raw.name === 'string' && raw.name.trim() && raw.name !== uuid) {
              return raw.name.trim();
            }
          } catch {
            /* ignore */
          }
          return null;
        };

        const queryProjectName = async (uuid: string): Promise<string | null> => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const info = (await bridge.callEda(
                'dmt_Project.getProjectInfo',
                [uuid],
                8000,
              )) as Record<string, unknown> | undefined;
              if (info) {
                const candidate =
                  (typeof info.friendlyName === 'string' && info.friendlyName.trim()) ||
                  (typeof info.name === 'string' && info.name.trim());
                if (candidate) return candidate;
              }
            } catch {
              /* retry once on timeout / transient IPC saturation */
            }
          }
          return null;
        };

        // Fetch project metadata in gentle batches of 6 to avoid saturating EasyEDA IPC
        const BATCH_SIZE = 6;
        for (let i = 0; i < seeds.length; i += BATCH_SIZE) {
          const batch = seeds.slice(i, i + BATCH_SIZE);
          const resolved = await Promise.all(
            batch.map(async (seed) => {
              const { uuid } = seed;
              const safeDir = uuid.replace(/[^a-zA-Z0-9_-]/g, '_');
              const shadowPath = path.join(workspacesRoot, safeDir).replace(/\\/g, '/');
              const metaPath = path.join(shadowPath, '.eda-project.json');
              const cachedName = await readCachedName(metaPath, uuid);

              let name =
                (uuid === currentProjectUuid && currentProjectName) ||
                seed.name ||
                cachedName ||
                uuid;

              // Only query EasyEDA per-project when getWorkspaceTree didn't already give us the name
              if (!seed.name && (force || !cachedName)) {
                const fetched = await queryProjectName(uuid);
                if (fetched) {
                  name = fetched;
                }
              }

              await fs.mkdir(shadowPath, { recursive: true });
              await fs
                .writeFile(
                  metaPath,
                  JSON.stringify(
                    {
                      uuid,
                      name,
                      teamCategory: seed.teamCategory,
                      teamName: seed.teamName,
                      updatedAt: new Date().toISOString(),
                    },
                    null,
                    2,
                  ),
                  'utf-8',
                )
                .catch(() => {});

              return {
                uuid,
                name,
                shadowPath,
                isCurrent: uuid === currentProjectUuid,
                teamCategory: seed.teamCategory,
                teamName: seed.teamName,
                teamUuid: seed.teamUuid,
              };
            }),
          );
          projects.push(...resolved);
        }

        const payload: CachedProjectsPayload = {
          ok: true,
          connected: true,
          workspaceName,
          currentProjectUuid,
          projects,
        };
        projectsCache = { data: payload, fetchedAt: Date.now() };
        return payload;
      } catch (err) {
        return {
          ok: false,
          connected: bridge.getContext().connected,
          workspaceName: null,
          currentProjectUuid: null,
          error: err instanceof Error ? err.message : String(err),
          projects: [],
        };
      }
    })();

    try {
      return await projectsInFlight;
    } finally {
      projectsInFlight = null;
    }
  };

  let wasEdaConnected = false;
  const bridge = new EdaBridge(
    () => {
      const nowConnected = bridge.getContext().connected;
      if (nowConnected && !wasEdaConnected) {
        // Pre-warm project list cache immediately on handshake (reuses disk names for speed)
        void fetchEdaProjects(false);
      } else if (!nowConnected) {
        projectsCache = null;
      }
      wasEdaConnected = nowConnected;
      broadcastState();
    },
    () => {
      openDefaultBrowser(getTargetUiUrl());
    },
  );
  bridge.startCliAutoDetect();
  const getEdaEnvironment = createEdaEnvironment(bridge);
  const migration = createMigrationService({ piAgentDir, bridge, getEdaEnvironment });

  // Best-effort hot sync: the disk result already stands, a failed open is only a warning.
  const openInClient = async (dir: string): Promise<string | undefined> => {
    try {
      await bridge.callCliCommand('open', { path: dir }, 20000);
      return undefined;
    } catch (error) {
      return `已写入磁盘，但客户端热同步失败：${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const workspaceRoutes = new Map<string, (body: Record<string, unknown>) => Promise<object>>([
    ['GET /api/eda/migration/state', () => migration.getState()],
    ['POST /api/eda/migration/export-online', body => migration.exportOnlineProjects(
      requestArray(body.projects, 'projects').map(value => {
        const project = requestObject(value);
        return {
          uuid: requestString(project.uuid, 'projects.uuid'),
          name: requestString(project.name, 'projects.name'),
          teamName: optionalRequestString(project.teamName, 'projects.teamName'),
          shadowPath: optionalRequestString(project.shadowPath, 'projects.shadowPath'),
        };
      }),
    )],
    ['POST /api/eda/migration/stage-backups', body => migration.stageBackups({
      items: body.items === undefined ? undefined : requestArray(body.items, 'items').map(value => {
        const item = requestObject(value);
        return { name: requestString(item.name, 'items.name'), zipPath: requestString(item.zipPath, 'items.zipPath') };
      }),
      customDir: optionalRequestString(body.customDir, 'customDir'),
    })],
    ['POST /api/eda/migration/import-eprj3', body => {
      const policy = body.conflictPolicy;
      if (policy !== undefined && policy !== 'skip' && policy !== 'rename' && policy !== 'merge') {
        throw new TypeError('conflictPolicy 须为 skip / rename / merge');
      }
      return migration.importStagedToEprj3({
        ids: requestIds(body.ids),
        targetFolderPath: requestString(body.targetFolderPath, 'targetFolderPath'),
        conflictPolicy: policy,
        copyLegacyAgentDir: optionalRequestBoolean(body.copyLegacyAgentDir, 'copyLegacyAgentDir'),
        initGit: optionalRequestBoolean(body.initGit, 'initGit'),
      });
    }],
    ['POST /api/eda/migration/merge', body => {
      const sessionId = requestString(body.sessionId, 'sessionId');
      const action = requestString(body.action, 'action');
      if (action === 'abort') return migration.merge.abort(sessionId);
      if (action === 'apply') {
        const choices: Record<string, 'local' | 'incoming'> = {};
        if (body.choices !== undefined) {
          for (const [relPath, choice] of Object.entries(requestObject(body.choices))) {
            if (choice !== 'local' && choice !== 'incoming') {
              throw new TypeError('choices.' + relPath + ' 须为 local 或 incoming');
            }
            choices[relPath] = choice;
          }
        }
        return migration.merge.apply(sessionId, {
          choices,
          message: optionalRequestString(body.message, 'message'),
          force: optionalRequestBoolean(body.force, 'force'),
        });
      }
      throw new TypeError('action 须为 apply 或 abort');
    }],
    ['DELETE /api/eda/migration/staging', body => migration.clearStaging({
      ids: requestIds(body.ids), clearAll: optionalRequestBoolean(body.clearAll, 'clearAll'),
    })],
    ['POST /api/eda/workspace/git-init', async body => initProjectGit(
      await requestEprj3Dir(body.projectDir), optionalRequestString(body.commitMessage, 'commitMessage'),
    )],
    ['POST /api/eda/workspace/checkpoint', async body => createCheckpoint(await requestEprj3Dir(body.projectDir), {
      message: optionalRequestString(body.message, 'message'),
      includeSessionDigest: optionalRequestBoolean(body.includeSessionDigest, 'includeSessionDigest'),
    })],
    ['POST /api/eda/worktrees', async body => {
      const projectDir = await requestEprj3Dir(body.projectDir);
      const action = requestString(body.action, 'action');
      const name = requestString(body.name, 'name');
      if (action === 'create') {
        return createWorktree(piAgentDir, projectDir, {
          name,
          baseRef: optionalRequestString(body.baseRef, 'baseRef'),
        });
      }
      if (action === 'remove') {
        return removeWorktree(piAgentDir, projectDir, {
          name,
          force: optionalRequestBoolean(body.force, 'force') === true,
        });
      }
      if (action === 'merge') {
        const result = await mergeWorktree(piAgentDir, projectDir, {
          name,
          deleteAfterMerge: optionalRequestBoolean(body.deleteAfterMerge, 'deleteAfterMerge') === true,
        });
        if (!result.merged) return result;
        const syncWarning = await openInClient(projectDir);
        return syncWarning ? { ...result, syncWarning } : result;
      }
      throw new TypeError('action 须为 create / remove / merge');
    }],
  ]);

  // GET routes that validate their own query (worktree whitelist, merge sessions).
  const queryRoutes = new Map<string, (query: URLSearchParams) => Promise<object>>([
    ['/api/eda/worktrees', async query => {
      const projectDir = await requestEprj3Dir(query.get('projectDir'));
      const kind = query.get('kind') || 'list';
      if (kind === 'list') return listWorktrees(piAgentDir, projectDir);
      const name = requestString(query.get('name'), 'name');
      const entry = await resolveWorktreeDir(piAgentDir, projectDir, name);
      if (kind === 'tree') return readEprj3Tree(entry.path);
      if (kind === 'score') return scoreWorktree(piAgentDir, projectDir, { name });
      if (kind === 'file') {
        return readProjectFileAtRef(
          entry.path,
          requestString(query.get('relPath'), 'relPath'),
          query.get('ref') || undefined,
        );
      }
      if (kind === 'diff') {
        return getProjectSemanticDiff(entry.path, {
          baseRef: query.get('baseRef') || undefined,
          headRef: query.get('headRef') || undefined,
          relPath: query.get('relPath') || undefined,
        });
      }
      throw new TypeError('kind 须为 list / tree / file / diff / score');
    }],
    ['/api/eda/migration/merge', async query => {
      const sessionId = requestString(query.get('sessionId'), 'sessionId');
      const kind = query.get('kind') || 'files';
      if (kind === 'files') return migration.merge.compare(sessionId);
      const relPath = requestString(query.get('relPath'), 'relPath');
      if (kind === 'diff') return migration.merge.fileDiff(sessionId, relPath);
      if (kind === 'file') {
        const side = query.get('side');
        if (side !== 'local' && side !== 'incoming') throw new TypeError('side 须为 local 或 incoming');
        return migration.merge.readFile(sessionId, relPath, side);
      }
      throw new TypeError('kind 须为 files / diff / file');
    }],
  ]);

  const ensureEdaConnected = async (): Promise<boolean> => {
    if (bridge.getContext().connected) return true;
    return await bridge.probeCliNow(true);
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'eda-pi-agent',
          daemonVersion: DAEMON_VERSION,
          expectedShellVersion: SHELL_VERSION,
          piVersion: piRuntime.piVersion,
          piAgentDir,
          edaConnected: bridge.getContext().connected,
          edaTransport: bridge.getTransportInfo(),
        }),
      );
      return;
    }

    if (urlPath === '/api/eda/projects' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      const force = (req.url ?? '').includes('force=1');
      const payload = await fetchEdaProjects(force);
      res.end(JSON.stringify(payload));
      return;
    }

    const readJsonBody = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    };

    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    const workspaceRoute = workspaceRoutes.get(`${req.method} ${urlPath}`);
    const eprj3ReadRoute = req.method === 'GET' ? eprj3ReadRoutes.get(urlPath) : undefined;
    const queryRoute = req.method === 'GET' ? queryRoutes.get(urlPath) : undefined;
    if (workspaceRoute || eprj3ReadRoute || queryRoute) {
      try {
        let payload: object;
        if (eprj3ReadRoute) {
          const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
          payload = await eprj3ReadRoute(path.resolve(requestString(query.get('projectDir'), 'projectDir')), query);
        } else if (queryRoute) {
          payload = await queryRoute(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams);
        } else {
          const body = req.method === 'GET' ? {} : requestObject(await readJsonBody());
          payload = await workspaceRoute!(body);
        }
        sendJson(200, { ok: true, ...payload });
      } catch (err) {
        const status = err instanceof TypeError || err instanceof SyntaxError ? 400 : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/environment' && req.method === 'GET') {
      try {
        const refresh = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('refresh') === '1';
        sendJson(200, await getEdaEnvironment(refresh));
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/cli/doc' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const kind = body.kind === 'format' ? 'doc.format' : 'doc.api';
        const input: Record<string, unknown> = {};
        if (typeof body.search === 'string' && body.search.trim()) input.search = body.search.trim();
        if (typeof body.class_name === 'string' && body.class_name.trim()) input.className = body.class_name.trim();
        if (typeof body.method_name === 'string' && body.method_name.trim()) input.methodName = body.method_name.trim();
        const data = await bridge.callCliCommand(kind, input, 10000);
        sendJson(200, { ok: true, kind, data });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/rpc' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const mode = body.mode === 'mutate' ? 'mutate' : 'query';
        const role = typeof body.role === 'string' ? body.role : '';

        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }

        const WRITE_METHOD_RE =
          /(^|\.)(create|delete|remove|modify|set|add|place|update|clear|move|rotate|paste|import|save|undo|redo|open|close|run)/i;

        const unwrapXmlItem = (val: unknown): unknown => {
          if (Array.isArray(val)) return val.map(unwrapXmlItem);
          if (val && typeof val === 'object') {
            const entries = Object.entries(val as Record<string, unknown>);
            if (entries.length === 1 && entries[0][0] === 'item') {
              return unwrapXmlItem(entries[0][1]);
            }
            const cleaned: Record<string, unknown> = {};
            for (const [k, v] of entries) cleaned[k] = unwrapXmlItem(v);
            return cleaned;
          }
          return val;
        };

        const normalizeRpcArgs = (rpcMethod: string, rawArgs: unknown): unknown[] => {
          const arr = Array.isArray(rawArgs) ? (unwrapXmlItem(rawArgs) as unknown[]) : [];
          if (rpcMethod === 'lib_Device.getByLcscIds') {
            if (arr.length === 0) return [[]];
            const flat: string[] = [];
            const collect = (x: unknown) => {
              if (Array.isArray(x)) x.forEach(collect);
              else if (typeof x === 'string' && x.trim()) flat.push(x.trim());
              else if (typeof x === 'number') flat.push(String(x));
              else if (x && typeof x === 'object') {
                const rec = x as Record<string, unknown>;
                const candidate = rec.lcscIds ?? rec.ids ?? rec.lcsc_ids ?? rec.item;
                if (candidate !== undefined) collect(candidate);
              }
            };
            collect(arr);
            return [flat];
          }
          if (rpcMethod === 'lib_Device.search' && arr.length > 1) {
            // EasyEDA throws on null optional args; keep only the keyword when optional slots are null
            if (arr.slice(1).some((v) => v === null || v === undefined)) {
              return [arr[0]];
            }
          }
          return arr;
        };

        if (mode === 'mutate') {
          if (role !== 'script') {
            sendJson(403, { ok: false, error: `权限拒绝：仅脚本角色 (script) 允许调用 eda_mutate，当前角色=${role || 'unknown'}` });
            return;
          }
          const ops = Array.isArray(body.operations)
            ? (body.operations as Array<{ method?: string; args?: unknown[]; timeoutMs?: number }>)
            : typeof body.method === 'string'
              ? [{ method: body.method, args: Array.isArray(body.args) ? body.args : [], timeoutMs: Number(body.timeoutMs) || 15000 }]
              : [];
          if (ops.length === 0) {
            sendJson(400, { ok: false, error: '缺少 operations 或 method 参数' });
            return;
          }
          const mutateTargetPage =
            typeof body.target_page === 'string' && body.target_page.trim()
              ? body.target_page.trim()
              : undefined;
          const mutateRes = await withCanvasLock(async () => {
            if (mutateTargetPage) {
              const sw = await ensureTargetSchematicPage(bridge, mutateTargetPage);
              if (!sw.ok) {
                return { ok: false, error: sw.error ?? `切换至原理图页 "${mutateTargetPage}" 失败` };
              }
            }
            const results: Array<{ index: number; method: string; ok: boolean; data?: unknown; error?: string }> = [];
            for (let i = 0; i < ops.length; i++) {
              const op = ops[i];
              if (!op.method || typeof op.method !== 'string') {
                results.push({ index: i, method: '', ok: false, error: '缺少 method' });
                return { ok: false, failedAt: i, results };
              }
              try {
                const data = await bridge.callEda(
                  op.method,
                  normalizeRpcArgs(op.method, op.args),
                  Number(op.timeoutMs) || 15000,
                );
                results.push({ index: i, method: op.method, ok: true, data });
              } catch (err) {
                results.push({
                  index: i,
                  method: op.method,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
                return { ok: false, failedAt: i, results };
              }
            }
            clearNetlistCache();
            return { ok: true, results };
          });
          sendJson(200, mutateRes);
          return;
        }

        // mode === 'query' (read-only)
        let method = typeof body.method === 'string' ? body.method.trim() : '';
        if (method.startsWith('eda.')) {
          method = method.slice(4);
        }
        if (!method) {
          sendJson(400, { ok: false, error: '缺少 method 参数' });
          return;
        }
        const leafMethod = method.includes('.') ? method.slice(method.lastIndexOf('.') + 1) : method;
        if (WRITE_METHOD_RE.test(leafMethod)) {
          sendJson(403, { ok: false, error: `只读接口 eda_query 禁止调用写方法: ${method}` });
          return;
        }
        try {
          const data = await bridge.callEda(
            method,
            normalizeRpcArgs(method, body.args),
            Number(body.timeoutMs) || 12000,
          );
          if (method === 'sch_Drc.check' && typeof data === 'boolean') {
            sendJson(200, {
              ok: true,
              status: data ? '通过' : '不通过',
              passed: data,
              hint: '如需具体错误/警告明细与页名映射，请直接调用 eda_drc_check。',
            });
            return;
          }
          const serialized = JSON.stringify(data) ?? '';
          const MAX_RAW_CHARS = 32_000;
          if (serialized.length > MAX_RAW_CHARS) {
            sendJson(200, {
              ok: true,
              truncated: true,
              original_chars: serialized.length,
              hint:
                method === 'sch_Netlist.getNetlist'
                  ? '原始网表体积过大已截断，请改用 eda_netlist_query 按位号/网络名/关键词精准查询（支持跨页且自动精简）。'
                  : '原始返回体积过大已截断，建议改用 eda_schematic_summary、eda_netlist_query 或 eda_component_pins 获取精简结构化数据。',
              preview: serialized.slice(0, 6000) + '\n... [truncated]',
            });
            return;
          }
          sendJson(200, { ok: true, data });
        } catch (rpcErr) {
          const errMsg = rpcErr instanceof Error ? rpcErr.message : String(rpcErr);
          const hint = buildEdaRpcHint(method, errMsg);
          sendJson(200, { ok: false, method, error: errMsg, ...(hint ? { hint } : {}) });
        }
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/eda/inspect/') && req.method === 'POST') {
      try {
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        const body = await readJsonBody();
        if (urlPath === '/api/eda/inspect/overview') {
          sendJson(200, await getProjectOverview(bridge));
          return;
        }
        if (urlPath === '/api/eda/inspect/schematic') {
          const result = await withCanvasLock(() =>
            getSchematicPageSummary(bridge, {
              target_page: typeof body.target_page === 'string' ? body.target_page : undefined,
              filter: typeof body.filter === 'string' ? body.filter : undefined,
              include_coords: body.include_coords === true,
              include_wires: body.include_wires === true,
              limit: typeof body.limit === 'number' ? body.limit : undefined,
            }),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/inspect/netlist') {
          const result = await queryNetlist(bridge, {
            designators: Array.isArray(body.designators) ? body.designators.map(String) : undefined,
            nets: Array.isArray(body.nets) ? body.nets.map(String) : undefined,
            search: typeof body.search === 'string' ? body.search : undefined,
            detail: body.detail === 'full' ? 'full' : 'compact',
            include_neighbors: body.include_neighbors !== false,
            include_auto_nets: body.include_auto_nets === true,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
            refresh: body.refresh === true,
          });
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/inspect/drc') {
          const result = await runDrcCheck(bridge, {
            strict: body.strict === true,
          });
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/inspect/render') {
          const rawRegion = body.region && typeof body.region === 'object' ? (body.region as Record<string, unknown>) : null;
          const region =
            rawRegion &&
            typeof rawRegion.minX === 'number' &&
            typeof rawRegion.minY === 'number' &&
            typeof rawRegion.maxX === 'number' &&
            typeof rawRegion.maxY === 'number'
              ? {
                  minX: rawRegion.minX,
                  minY: rawRegion.minY,
                  maxX: rawRegion.maxX,
                  maxY: rawRegion.maxY,
                }
              : undefined;
          const result = await withCanvasLock(() =>
            renderSchematicPage(bridge, {
              page: typeof body.page === 'string' ? body.page : undefined,
              mode: body.mode === 'viewport' ? 'viewport' : 'full',
              width: typeof body.width === 'number' ? body.width : undefined,
              region,
              restore_tab: body.restore_tab !== false,
              cwd: typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir,
            }),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/inspect/pins') {
          const result = await withCanvasLock(() =>
            getComponentPins(bridge, {
              target_page: typeof body.target_page === 'string' ? body.target_page : undefined,
              designators: Array.isArray(body.designators) ? body.designators.map(String) : undefined,
              primitive_ids: Array.isArray(body.primitive_ids) ? body.primitive_ids.map(String) : undefined,
            }),
          );
          sendJson(200, result);
          return;
        }
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/audit' && req.method === 'POST') {
      try {
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await withCanvasLock(() =>
          auditSchematic(bridge, {
            ...(body as unknown as AuditSchematicInput),
            cwd,
          }),
        );
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/tidy' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const role = typeof body.role === 'string' ? body.role : '';
        if (role !== 'script' && role !== 'audit') {
          sendJson(403, {
            ok: false,
            error: `权限拒绝：仅审计角色 (audit) 或脚本角色 (script) 允许调用保拓扑版面整修接口，当前角色=${role || 'unknown'}`,
          });
          return;
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await withCanvasLock(() =>
          tidySchematic(bridge, {
            ...(body as unknown as TidySchematicInput),
            cwd,
          }),
        );
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/ensure-page' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const role = typeof body.role === 'string' ? body.role : '';
        if (!new Set(['orchestrator', 'script', 'audit', 'system']).has(role)) {
          sendJson(403, {
            ok: false,
            error: `权限拒绝：/api/eda/sch/ensure-page 不允许角色=${role || 'unknown'}`,
          });
          return;
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        const targetPage = typeof body.target_page === 'string' ? body.target_page.trim() : '';
        if (!targetPage) {
          sendJson(400, { ok: false, error: '缺少 target_page 参数' });
          return;
        }
        const result = await withCanvasLock(() => ensureOrCreateSchematicPage(bridge, targetPage));
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/eda/sch/') && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const role = typeof body.role === 'string' ? body.role : '';
        const allowedRoles =
          urlPath === '/api/eda/sch/connect' || urlPath === '/api/eda/sch/edit'
            ? new Set(['script', 'audit'])
            : new Set(['script']);
        if (!allowedRoles.has(role)) {
          sendJson(403, {
            ok: false,
            error: `权限拒绝：${urlPath} 仅允许 ${Array.from(allowedRoles).join('/')} 角色调用，当前角色=${role || 'unknown'}`,
          });
          return;
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        if (urlPath === '/api/eda/sch/place') {
          const result = await withCanvasLock(() =>
            placeSchematicComponents(bridge, body as unknown as PlaceSchematicInput),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/connect') {
          const result = await withCanvasLock(() =>
            connectSchematicNets(bridge, body as unknown as ConnectSchematicInput),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/edit') {
          const result = await withCanvasLock(() =>
            editSchematicPrimitives(bridge, { ...(body as unknown as EditSchematicInput), role }),
          );
          sendJson(200, result);
          return;
        }
        sendJson(404, { ok: false, error: `未知原理图写入接口: ${urlPath}` });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/search' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const result = await searchParts(bridge, {
          query: typeof body.query === 'string' ? body.query : undefined,
          lcsc_ids: Array.isArray(body.lcsc_ids) ? body.lcsc_ids.map(String) : undefined,
          package: typeof body.package === 'string' ? body.package : undefined,
          basic_only: body.basic_only === true,
          in_stock_only: body.in_stock_only === true,
          limit: typeof body.limit === 'number' ? body.limit : 6,
          inspect_eda_lib: body.inspect_eda_lib === true,
        });
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/web/search' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const result = await unifiedWebSearch({
          query: typeof body.query === 'string' ? body.query : undefined,
          limit: typeof body.limit === 'number' ? body.limit : 5,
          fetch_urls: Array.isArray(body.fetch_urls) ? body.fetch_urls.map(String) : undefined,
          fetch_top: typeof body.fetch_top === 'number' ? body.fetch_top : 0,
          engines: Array.isArray(body.engines) ? body.engines.map(String) : undefined,
          max_content_chars:
            typeof body.max_content_chars === 'number' ? body.max_content_chars : undefined,
        });
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/datasheet' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await fetchDatasheet(
          cwd,
          {
            lcsc_id: typeof body.lcsc_id === 'string' ? body.lcsc_id : undefined,
            mpn: typeof body.mpn === 'string' ? body.mpn : undefined,
            pdf_url: typeof body.pdf_url === 'string' ? body.pdf_url : undefined,
            prefer_official: body.prefer_official === true,
          },
          undefined,
          bridge,
        );
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/ocr' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await ocrDatasheetPages({
          cwd,
          lcsc_id: typeof body.lcsc_id === 'string' ? body.lcsc_id : undefined,
          local_path: typeof body.local_path === 'string' ? body.local_path : undefined,
          pages: Array.isArray(body.pages)
            ? (body.pages as number[])
            : typeof body.pages === 'string'
              ? body.pages
              : '',
          force_refresh: body.force_refresh === true,
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/ocr/test' && req.method === 'POST') {
      try {
        const result = await testOcrConnection();
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/vision/analyze' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await analyzeImageWithVision({
          cwd,
          image_path: typeof body.image_path === 'string' ? body.image_path : undefined,
          pdf_path: typeof body.pdf_path === 'string' ? body.pdf_path : undefined,
          lcsc_id: typeof body.lcsc_id === 'string' ? body.lcsc_id : undefined,
          pages: Array.isArray(body.pages)
            ? (body.pages as number[])
            : typeof body.pages === 'string'
              ? body.pages
              : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : '',
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/vision/test' && req.method === 'POST') {
      try {
        const result = await testVisionConnection();
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/workflow/plan' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd') || options.workspaceDir;
        const result = await readPlanFiles(cwd);
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/workflow/module' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd') || options.workspaceDir;
        const taskId = reqUrl.searchParams.get('task_id') || '';
        const result = await readModuleArtifactSummary(cwd, taskId);
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/workflow/task-status' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const taskId = typeof body.task_id === 'string' ? body.task_id : '';
        const status = typeof body.status === 'string' ? body.status : '';
        const validStatuses = new Set([
          'pending',
          'selecting',
          'waiting_user',
          'selection_review',
          'selection_locked',
          'scripting',
          'completed',
        ]);
        if (!validStatuses.has(status)) {
          sendJson(400, { ok: false, error: `无效的任务状态: ${status}` });
          return;
        }
        const result = await setPlanTaskStatus(
          cwd,
          taskId,
          status as Parameters<typeof setPlanTaskStatus>[2],
        );
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/workflow/plan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const planYaml = typeof body.plan_yaml === 'string' ? body.plan_yaml : '';
        const planMd = typeof body.plan_md === 'string' ? body.plan_md : undefined;
        const result = await savePlanFiles(cwd, { plan_yaml: planYaml, plan_md: planMd });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/workflow/artifact' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const taskId = typeof body.task_id === 'string' ? body.task_id : '';
        const role =
          body.role === 'selection' ||
          body.role === 'script' ||
          body.role === 'orchestrator' ||
          body.role === 'audit'
            ? body.role
            : 'selection';
        const result = await submitModuleArtifact(cwd, {
          task_id: taskId,
          role,
          circuit_yaml: typeof body.circuit_yaml === 'string' ? body.circuit_yaml : undefined,
          design_md: typeof body.design_md === 'string' ? body.design_md : undefined,
          report_md: typeof body.report_md === 'string' ? body.report_md : undefined,
          audit_scope: body.audit_scope === 'project' ? 'project' : body.audit_scope === 'page' ? 'page' : undefined,
          target_page: typeof body.target_page === 'string' ? body.target_page : undefined,
          verdict:
            body.verdict === 'pass' || body.verdict === 'fail' || body.verdict === 'pass_with_warnings'
              ? body.verdict
              : undefined,
          summary: typeof body.summary === 'string' ? body.summary : '',
          write_mode: body.write_mode === 'append' ? 'append' : 'replace',
          finalize: body.finalize !== false,
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/memory/')) {
      const memory = getPartsMemoryService();
      try {
        if (urlPath === '/api/memory/parts/search' && req.method === 'POST') {
          const body = await readJsonBody();
          const result = await memory.searchPartsMemory({
            query: typeof body.query === 'string' ? body.query : undefined,
            package: typeof body.package === 'string' ? body.package : undefined,
            basic_only: body.basic_only === true,
            verified_only: body.verified_only === true,
            include_blacklisted: body.include_blacklisted === true,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
          });
          sendJson(200, result);
          return;
        }

        if (urlPath === '/api/memory/parts' && req.method === 'GET') {
          const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          const q = parsedUrl.searchParams;
          const listed = memory.listParts({
            query: q.get('query') ?? undefined,
            pkg: q.get('pkg') ?? q.get('package') ?? undefined,
            library_type: q.get('library_type') ?? undefined,
            trust_level: q.get('trust_level') ?? undefined,
            include_blacklisted:
              q.get('include_blacklisted') === '1' || q.get('include_blacklisted') === 'true',
            offset: q.has('offset') ? Number(q.get('offset')) : undefined,
            limit: q.has('limit') ? Number(q.get('limit')) : undefined,
          });
          sendJson(200, { ok: true, total: listed.total, results: listed.items });
          return;
        }

        if (urlPath === '/api/memory/parts' && req.method === 'POST') {
          const body = await readJsonBody();
          const rawItems = Array.isArray(body.items)
            ? body.items
            : Array.isArray(body.parts)
              ? body.parts
              : [body];
          const items = (rawItems as unknown[]).filter(
            (x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object',
          );
          const result = memory.importParts(items as never);
          sendJson(result.ok ? 200 : 400, result);
          return;
        }

        const partMatch = /^\/api\/memory\/parts\/([^/]+)$/.exec(urlPath);
        if (partMatch && req.method === 'PATCH') {
          const body = await readJsonBody();
          const patched = memory.patchPart(decodeURIComponent(partMatch[1]), body as never);
          if (!patched) {
            sendJson(404, { ok: false, error: '未找到该物料或 lcsc_id 非法' });
            return;
          }
          sendJson(200, { ok: true, part: patched });
          return;
        }
        if (partMatch && req.method === 'DELETE') {
          const deleted = memory.deletePart(decodeURIComponent(partMatch[1]));
          sendJson(deleted ? 200 : 404, {
            ok: deleted,
            ...(deleted ? {} : { error: '未找到该物料或 lcsc_id 非法' }),
          });
          return;
        }

        if (urlPath === '/api/memory/stats' && req.method === 'GET') {
          sendJson(200, { ok: true, ...memory.getStats() });
          return;
        }

        if (urlPath === '/api/memory/reindex' && req.method === 'POST') {
          sendJson(200, { ok: true, ...(await memory.reindexActiveSpace()) });
          return;
        }

        if (urlPath === '/api/memory/compact' && req.method === 'POST') {
          sendJson(200, memory.compact());
          return;
        }

        if (urlPath === '/api/memory/prune-spaces' && req.method === 'POST') {
          const body = await readJsonBody();
          const maxSpaces = typeof body.maxSpaces === 'number' ? body.maxSpaces : undefined;
          sendJson(200, { ok: true, ...memory.pruneSpaces(maxSpaces) });
          return;
        }

        if (urlPath === '/api/memory/test-embedding' && req.method === 'POST') {
          sendJson(200, await memory.testEmbedding());
          return;
        }

        if (urlPath === '/api/memory/test-reranker' && req.method === 'POST') {
          sendJson(200, await memory.testReranker());
          return;
        }
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }

    if (urlPath.startsWith('/api/')) {
      sendJson(404, { ok: false, error: `Unknown API route: ${req.method} ${urlPath}` });
      return;
    }

    // Serve static web-ui bundle
    const safeRel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const filePath = path.join(uiDistDir, safeRel);
    try {
      const data = await fs.readFile(filePath);
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      try {
        const indexData = await fs.readFile(path.join(uiDistDir, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(indexData);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('The daemon does not serve a UI. Start the console: `node scripts/launch.mjs` (release) or `node scripts/launch-pinion.mjs` (repo).');
      }
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (urlPath !== '/ws/eext' && urlPath !== '/ws/ui') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (urlPath === '/ws/eext') {
        bridge.attachSocket(ws, `http://127.0.0.1:${boundPort}/`);
        return;
      }

      uiClients.add(ws);
      broadcastState();

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as UiToDaemonMessage;
          if (msg.type === 'send_message') {
            scheduler.appendUserMessage(msg.sessionId, msg.content);
            broadcastState();
          } else if (msg.type === 'resolve_decision') {
            scheduler.resolveUserDecision(
              msg.sessionId,
              msg.selectedOptionId,
              msg.customInstruction,
            );
            broadcastState();
          } else if (msg.type === 'approve_selection') {
            scheduler.approveSelectionAndDispatchScript(msg.taskId);
            broadcastState();
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        uiClients.delete(ws);
      });
    });
  });

  const targetPort = Number(process.env.EDA_PORT || DEFAULT_PORT_START);
  const started = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(targetPort, '127.0.0.1', () => resolve(true));
  });
  if (started) {
    boundPort = targetPort;
    const uiUrl = getTargetUiUrl();
    console.log(`[agent-daemon] Listening on http://127.0.0.1:${targetPort} (UI: ${uiUrl})`);
    if (options.autoOpenBrowser) {
      openDefaultBrowser(uiUrl);
    }
    return { port: targetPort };
  }

  throw new Error(`Port ${targetPort} is already in use`);
}
