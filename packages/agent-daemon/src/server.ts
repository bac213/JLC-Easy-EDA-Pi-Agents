import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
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
import {
  capturePcbSceneReadOnly,
  createPcbLayout,
  listPcbGuiSessions,
  SnapCollisionError,
} from './pcb/layoutService.js';
import { editRefs } from './pcb/placementEdit.js';
import { piLayoutAgent } from './pcb/piLayoutAgent.js';
import { readPcbBrief, readPcbConstraints, savePcbBrief, scanProjectForPcbHandoff } from './pcb/briefStore.js';
import {
  computeTopologyMatrix,
  loadCompressedModuleDigests,
  previewFloorplanPlacement,
  previewInterModuleTrunks,
  readPcbFloorplan,
  savePcbFloorplan,
} from './pcb/floorplanService.js';
import { runPcbFullAudit, type OfficialDrcInput } from './pcb/reviewAuditService.js';
import { getRustCoreStatus } from './pcb/rustCoreBridge.js';
import {
  formatVoxelMapForLlm,
  translateGridPartMoves,
  translateGridRouteHints,
  type GridPartMoveInput,
  type GridRouteHintInput,
} from './pcb/voxelPlanService.js';
import {
  buildModuleDigestFromReview,
  createChatProposalStore,
  detectLayoutDegradations,
  diffReviewMetrics,
  extractReviewMetrics,
  listPcbModuleDigests,
  projectAnchorRelativeGeometry,
  removePcbConstraints,
  savePcbModuleDigest,
  upsertPcbConstraints,
  type PcbConstraintsPatch,
  type PcbConstraintsRemoval,
} from './pcb/localStageService.js';
import {
  analyzeAnchorSubcircuitGnn,
  analyzeBoardDecouplingGnn,
  type AnchorGnnPrior,
} from './pcb/gnnSubcircuit.js';
import { EdaBridge } from './bridge/edaBridge.js';
import { createEdaEnvironment } from './bridge/edaEnvironment.js';
import { PiRuntimeManager } from './runtime/piRuntime.js';
import { TaskGateScheduler } from './scheduler/taskGateScheduler.js';
import {
  buildEdaRpcHint,
  clearNetlistCache,
  collectSchematicPlacementsReadOnly,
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
import { fetchDatasheet, registerPartPitfallMatcher, searchParts } from './tools/partsService.js';
import { unifiedWebSearch } from './tools/searchProvider.js';
import {
  readModuleArtifactSummary,
  readPlanFiles,
  savePlanFiles,
  setPlanTaskStatus,
  submitModuleArtifact,
} from './tools/workflowService.js';
import { getPartsMemoryService } from './tools/partsMemoryService.js';
import { getLcscCatalogStore, type CatalogParamFilter, type CatalogQueryScope } from './tools/lcscCatalogStore.js';
import { parseQuantity, resolveCanonicalKey, resolveCatalogPrefixes } from './tools/lcscParamParser.js';
import { getSubcircuitStore, type ModuleDomain, type ModuleTrustLevel } from './tools/subcircuitStore.js';
import {
  getLessonSkillStore,
  type LessonKind,
  type LessonSeverity,
  type LessonStage,
  type LessonTrustLevel,
} from './tools/lessonSkillStore.js';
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
  const resolveWorkspaceForProject = (projectUuid?: string): string | null => {
    const projects = projectsCache?.data.projects ?? [];
    if (projectUuid) {
      const hit = projects.find((p) => p.uuid === projectUuid);
      if (hit?.shadowPath && existsSync(hit.shadowPath)) return hit.shadowPath;
      const safeDir = projectUuid.replace(/[^a-zA-Z0-9_-]/g, '_');
      const directPath = path.join(workspacesRoot, safeDir);
      if (existsSync(directPath)) return directPath;
    }
    const current = projects.find((p) => p.isCurrent);
    if (current?.shadowPath && existsSync(current.shadowPath)) return current.shadowPath;
    const ctxProjectName = bridge.getContext().projectName?.trim();
    if (ctxProjectName) {
      const byName = projects.find((p) => p.name === ctxProjectName);
      if (byName?.shadowPath && existsSync(byName.shadowPath)) return byName.shadowPath;
    }
    return null;
  };
  const pcbLayout = createPcbLayout(
    bridge,
    withCanvasLock,
    undefined,
    undefined,
    piLayoutAgent(piAgentDir),
    (scene) => {
      const dir = resolveWorkspaceForProject(scene.target.project);
      return dir ? readPcbBrief(dir) : null;
    },
    (scene) => {
      const dir = resolveWorkspaceForProject(scene.target.project);
      return dir ? readPcbConstraints(dir) : null;
    },
  );
  const chatProposals = createChatProposalStore();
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

    if (urlPath === '/api/eda/pcb/overview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        const sessions = await listPcbGuiSessions(bridge).catch(() => []);
        const brief = cwd ? readPcbBrief(cwd) : null;
        let activeBoard: Record<string, unknown> | undefined;
        let captureError: string | undefined;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        if (sessions.length > 0 && (requestedSession || sessions.length === 1)) {
          try {
            const snap = await capturePcbSceneReadOnly(bridge, withCanvasLock, requestedSession);
            const boardW =
              Math.round((snap.scene.board.maxXNm - snap.scene.board.minXNm) / 10_000) / 100;
            const boardH =
              Math.round((snap.scene.board.maxYNm - snap.scene.board.minYNm) / 10_000) / 100;
            const selectedRefs = snap.scene.parts
              .filter((p) => snap.scene.selected.includes(p.id))
              .map((p) => p.ref);
            const nets = new Set<string>();
            for (const p of snap.scene.parts) for (const pin of p.pins) if (pin.net) nets.add(pin.net);
            activeBoard = {
              session: snap.session,
              title: snap.title,
              pcb_id: snap.scene.target.pcb.slice(-8),
              board_mm: { width: boardW, height: boardH },
              part_count: snap.scene.parts.length,
              net_count: nets.size,
              selected_refs: selectedRefs,
            };
          } catch (err) {
            captureError = err instanceof Error ? err.message : String(err);
          }
        }
        sendJson(200, {
          ok: true,
          sessions,
          ...(activeBoard ? { active_board: activeBoard } : {}),
          ...(captureError ? { capture_note: captureError } : {}),
          has_pcb_brief: Boolean(brief),
          ...(brief
            ? {
                brief_summary: {
                  source: brief.source,
                  project_name: brief.project_name,
                  modules: brief.modules.length,
                  nets: brief.nets.length,
                  peripherals: brief.decoupling_and_peripherals.length,
                  unverified_uncertain: brief.uncertain_items.filter((u) => !u.verified).length,
                },
              }
            : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/handoff/scan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const includePcb = body.include_pcb !== false;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        let pcbScene = undefined;
        let pcbNote: string | undefined;
        if (includePcb) {
          try {
            const snap = await capturePcbSceneReadOnly(bridge, withCanvasLock, requestedSession);
            pcbScene = snap.scene;
          } catch (err) {
            pcbNote = err instanceof Error ? err.message : String(err);
          }
        }
        const scan = scanProjectForPcbHandoff(cwd, pcbScene);
        if (pcbScene && scan.pcb?.decoupling_candidates?.length) {
          try {
            const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2500 });
            const gnnHints = await analyzeBoardDecouplingGnn(pcbScene, {
              schPlacements: schPlacements.size > 0 ? schPlacements : undefined,
            });
            if (gnnHints.size > 0) {
              for (const cand of scan.pcb.decoupling_candidates) {
                const hint = gnnHints.get(cand.ref.toUpperCase());
                if (hint) {
                  Object.assign(cand, {
                    gnn_role: hint.role,
                    gnn_confidence: hint.confidence,
                    gnn_schematic_used: hint.schematic_used,
                    gnn_top_owners: hint.top_owners,
                  });
                }
              }
            }
          } catch {
            /* GNN advisory hints are strictly best-effort */
          }
        }
        sendJson(200, { ok: true, ...scan, ...(pcbNote ? { pcb_note: pcbNote } : {}) });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/handoff/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const payload =
          typeof body.brief_yaml === 'string' && body.brief_yaml.trim()
            ? (await import('yaml')).parse(body.brief_yaml)
            : body.brief;
        const saved = savePcbBrief(cwd, payload);
        sendJson(200, {
          ok: true,
          yaml_path: saved.yamlPath,
          md_path: saved.mdPath,
          summary: {
            source: saved.brief.source,
            project_name: saved.brief.project_name,
            modules: saved.brief.modules.length,
            nets: saved.brief.nets.length,
            peripherals: saved.brief.decoupling_and_peripherals.length,
            pin_functions: saved.brief.pin_functions.length,
            unverified_uncertain: saved.brief.uncertain_items.filter((u) => !u.verified).length,
          },
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/brief' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd')?.trim() || resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(200, { ok: true, brief: null });
          return;
        }
        sendJson(200, { ok: true, brief: readPcbBrief(cwd) });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/ticket-context' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const ticket = reqUrl.searchParams.get('ticket')?.trim() || '';
        const shouldRenew = reqUrl.searchParams.get('renew') === '1';
        if (ticket && shouldRenew) {
          pcbLayout.renewTicket(ticket);
        }
        const ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
        if (!ctx) {
          const latestTicket = pcbLayout.getLatestTicketForSession();
          sendJson(404, {
            ok: false,
            error: '当前预览票据已过期或不存在，请先在工作台重新读取选区',
            ...(latestTicket ? { latest_ticket: latestTicket } : {}),
          });
          return;
        }
        const workspaceDir = resolveWorkspaceForProject(ctx.scene.target.project);
        const partNames = new Map<string, string>(
          ctx.scene.parts.filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
        );
        const degradations = detectLayoutDegradations(ctx.review, ctx.brief, ctx.constraints, partNames);
        let schematicPages: string[] = [];
        let likelySchematicPage: string | null = null;
        try {
          const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 3000)) as
            | Array<Record<string, unknown>>
            | undefined;
          if (Array.isArray(rawPages)) {
            schematicPages = rawPages
              .map((p) => (typeof p?.name === 'string' ? p.name.trim() : ''))
              .filter(Boolean);
            const anchorLow = ctx.review.anchor.ref.toLowerCase();
            if (anchorLow.length >= 2) {
              likelySchematicPage =
                schematicPages.find((n) => n.toLowerCase() === anchorLow) ??
                schematicPages.find((n) => n.toLowerCase().includes(anchorLow)) ??
                null;
            }
          }
        } catch {
          /* schematic page hint is best-effort */
        }
        sendJson(200, {
          ok: true,
          ticket,
          session: ctx.session,
          workspace_dir: workspaceDir,
          anchor_ref: ctx.review.anchor.ref,
          anchor_name: ctx.review.anchor.name,
          move_refs: ctx.review.moves.map((m) => m.ref),
          skipped_count: ctx.review.skipped.length,
          locked_refs: ctx.locked,
          has_brief: Boolean(ctx.brief),
          ...(schematicPages.length ? { schematic_pages: schematicPages } : {}),
          ...(likelySchematicPage ? { likely_schematic_page: likelySchematicPage } : {}),
          degradations,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/inspect-selection' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const existingTicket =
          typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : undefined;
        const existingCtx = existingTicket ? pcbLayout.getTicketContext(existingTicket) : null;

        let pickedId: string;
        let pickedTitle = 'JLCEDA Pro';
        let ticket: string | null = null;
        let previewBriefEvidence: unknown = [];
        let previewPersistedConstraints: unknown = null;
        let ctx = existingCtx;
        let review: Parameters<typeof extractReviewMetrics>[0];

        if (existingCtx && existingTicket) {
          // Reuse the workbench's live ticket cleanly without retiring/invalidating it!
          pcbLayout.renewTicket(existingTicket);
          pickedId = existingCtx.session;
          ticket = existingTicket;
          review = existingCtx.review;
          const anchorBody = existingCtx.scene.parts.find((p) => p.ref === review.anchor.ref);
          if (existingCtx.brief) {
            const { projectBriefForAnchor } = await import('./pcb/briefStore.js');
            previewBriefEvidence = projectBriefForAnchor(
              existingCtx.brief,
              review.anchor.ref,
              review.moves.map((m) => m.ref),
              anchorBody?.pins,
            ).evidence;
          }
          previewPersistedConstraints = existingCtx.constraints
            ? {
                lockedRefs: existingCtx.constraints.locked_refs,
                protectedExits: existingCtx.constraints.protected_exits,
                priorityTargets: existingCtx.constraints.priority_targets,
              }
            : null;
        } else {
          const sessions = await listPcbGuiSessions(bridge);
          const requested =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          const picked = requested
            ? sessions.find((s) => s.id === requested)
            : sessions.length === 1
              ? sessions[0]
              : undefined;
          if (!picked) {
            sendJson(400, {
              ok: false,
              error:
                sessions.length === 0
                  ? '未检测到打开的嘉立创 PCB 窗口，请先打开目标 PCB 后重试。'
                  : `检测到 ${sessions.length} 个嘉立创窗口，请先通过 session 指定目标窗口。`,
              sessions,
            });
            return;
          }
          pickedId = picked.id;
          pickedTitle = picked.title;
          const preview = (await pcbLayout({
            action: 'preview',
            session: picked.id,
            compare: true,
            discover: true,
          })) as Record<string, unknown>;
          ticket = typeof preview.ticket === 'string' ? preview.ticket : null;
          ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
          review = ctx?.review ?? (preview.review as Parameters<typeof extractReviewMetrics>[0]);
          previewBriefEvidence = preview.briefEvidence ?? [];
          previewPersistedConstraints = preview.persistedConstraints ?? null;
        }

        const partNames = new Map<string, string>(
          (ctx?.scene.parts ?? []).filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
        );
        const degradations = detectLayoutDegradations(review, ctx?.brief, ctx?.constraints, partNames);
        const metrics = extractReviewMetrics(review);
        const previewPngBase64 = ticket ? await pcbLayout.renderTicketPreviewPng(ticket) : undefined;
        const sourceSessionId =
          typeof body.source_session_id === 'string' && body.source_session_id.trim()
            ? body.source_session_id.trim()
            : undefined;
        const geom = ctx ? projectAnchorRelativeGeometry(ctx.scene, review) : null;
        const proposal = ticket
          ? chatProposals.add({
              session: pickedId,
              ticket,
              anchorRef: review.anchor.ref,
              kind: 'inspection',
              summary: `${review.anchor.ref} 局部选区快照：拟放 ${review.moves.length} 件，保留 ${review.skipped.length} 件`,
              sourceSessionId,
              planSnapshot: ctx?.plan,
              degradations,
              previewPngBase64,
            })
          : null;
        const workbenchUrl = `/pcb-layout?session=${encodeURIComponent(pickedId)}${proposal ? `&proposal=${encodeURIComponent(proposal.id)}` : ''}`;
        let inspectSchPages: string[] = [];
        let inspectLikelyPage: string | null = null;
        try {
          const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 3000)) as
            | Array<Record<string, unknown>>
            | undefined;
          if (Array.isArray(rawPages)) {
            inspectSchPages = rawPages
              .map((p) => (typeof p?.name === 'string' ? p.name.trim() : ''))
              .filter(Boolean);
            const anchorLow = review.anchor.ref.toLowerCase();
            if (anchorLow.length >= 2) {
              inspectLikelyPage =
                inspectSchPages.find((n) => n.toLowerCase() === anchorLow) ??
                inspectSchPages.find((n) => n.toLowerCase().includes(anchorLow)) ??
                null;
            }
          }
        } catch {
          /* schematic page hint is best-effort */
        }
        let gnnPrior: AnchorGnnPrior | null = null;
        if (ctx?.scene) {
          try {
            const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2000 });
            gnnPrior = await analyzeAnchorSubcircuitGnn(ctx.scene, review.anchor.ref, {
              focusRefs: review.moves.map((m) => m.ref),
              skippedRefs: review.skipped.map((s) => s.ref),
              schPlacements: schPlacements.size > 0 ? schPlacements : undefined,
              topK: 3,
            });
          } catch {
            /* GNN prior is strictly best-effort */
          }
        }
        sendJson(200, {
          ok: true,
          reused_live_ticket: Boolean(existingCtx),
          session: pickedId,
          session_title: pickedTitle,
          ticket,
          proposal_id: proposal?.id ?? null,
          workbench_url: workbenchUrl,
          ...(inspectSchPages.length
            ? {
                schematic_pages: inspectSchPages,
                ...(inspectLikelyPage ? { likely_schematic_page: inspectLikelyPage } : {}),
                schematic_render_hint: `看局部原理图请调用 eda_render_schematic({ ref: "${review.anchor.ref}"${inspectLikelyPage ? `, page: "${inspectLikelyPage}"` : ''} })（在 PCB 页务必传 ref 或 page，不可都省略）`,
              }
            : {}),
          ...(gnnPrior ? { gnn_prior: gnnPrior } : {}),
          ...(geom ? { coord_convention: geom.coord_convention, gap_mm: geom.gap_mm } : {}),
          anchor: {
            ref: review.anchor.ref,
            name: review.anchor.name,
            dnp: review.anchor.dnp,
            ...(geom ? { bounds_mm: geom.anchor_bounds_mm, pins: geom.anchor_pins } : {}),
          },
          metrics,
          degradations,
          moves: review.moves.map((m) => {
            const g = geom?.moves_by_ref.get(m.ref);
            return {
              ref: m.ref,
              name: partNames.get(m.ref.toUpperCase()),
              net: m.net,
              target_pin: m.target,
              mm: Math.round(m.mm * 100) / 100,
              rotation: m.rotation,
              rotatable: m.rotatable,
              dnp: m.dnp,
              ...(g
                ? {
                    center_mm: g.center_mm,
                    size_mm: g.size_mm,
                    bounds_mm: g.bounds_mm,
                    target_pin_xy_mm: g.target_pin_xy_mm,
                    pads: g.pads,
                  }
                : {}),
            };
          }),
          ...(geom
            ? {
                nearby_obstacles: geom.nearby_obstacles,
                assembly_clearances: geom.assembly_clearances,
              }
            : {}),
          skipped: review.skipped.slice(0, 40),
          routes_summary: {
            local_total: (review.routes ?? []).filter((r) => r.kind === 'local').length,
            local_blocked: (review.routes ?? []).filter((r) => r.kind === 'local' && Boolean(r.reason)).length,
            exit_total: (review.routes ?? []).filter((r) => r.kind === 'exit').length,
            exit_blocked: (review.routes ?? []).filter((r) => r.kind === 'exit' && Boolean(r.reason)).length,
            blocked_items: (review.routes ?? [])
              .filter((r) => Boolean(r.reason))
              .map((r) => ({ kind: r.kind, ref: r.ref, pin: r.pin, net: r.net, reason: r.reason })),
          },
          brief_evidence: previewBriefEvidence,
          persisted_constraints: previewPersistedConstraints,
          preview_png_base64: previewPngBase64,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/trial-edit' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return;
        }
        const prior = body.prior === 'before' ? 'before' : undefined;
        const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined;
        const chainFromId =
          typeof body.chain_from_proposal_id === 'string' && body.chain_from_proposal_id.trim()
            ? body.chain_from_proposal_id.trim()
            : undefined;
        const sourceSessionId =
          typeof body.source_session_id === 'string' && body.source_session_id.trim()
            ? body.source_session_id.trim()
            : undefined;

        const parentProposal = chainFromId ? chatProposals.get(chainFromId) : null;
        if (chainFromId) {
          if (!parentProposal || parentProposal.ticket !== ticket || !parentProposal.planSnapshot) {
            sendJson(400, {
              ok: false,
              error: 'chain_from_proposal_id 无效、已过期或不属于当前 ticket',
            });
            return;
          }
        }
        const priorEdits = parentProposal
          ? parentProposal.edits ?? (parentProposal.edit ? [parentProposal.edit] : [])
          : [];
        if (priorEdits.length >= 16) {
          sendJson(400, { ok: false, error: '单链多步试排最多串联 16 步，请先在工作台采纳阶段成果' });
          return;
        }

        const sim = await pcbLayout.simulateTicketEdit(
          ticket,
          body.edit,
          prior,
          parentProposal?.planSnapshot as Parameters<typeof pcbLayout.simulateTicketEdit>[3],
        );
        const stepMetricsDiff = diffReviewMetrics(
          extractReviewMetrics(sim.beforeReview),
          extractReviewMetrics(sim.afterReview),
        );
        const cumulativeMetricsDiff = diffReviewMetrics(
          extractReviewMetrics(sim.ticketBaselineReview),
          extractReviewMetrics(sim.afterReview),
        );
        const simPartNames = new Map<string, string>(
          sim.scene.parts.filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
        );
        const beforeDeg = detectLayoutDegradations(sim.beforeReview, sim.brief, sim.constraints, simPartNames);
        const afterDeg = detectLayoutDegradations(sim.afterReview, sim.brief, sim.constraints, simPartNames);
        const edits = [...priorEdits, sim.edit];
        const stepPrefix = edits.length > 1 ? `[${edits.length} 步联动] ` : '';
        const summary =
          `${stepPrefix}${reason || `${sim.anchorRef} 局部试排：${cumulativeMetricsDiff.badges.slice(0, 3).join(' · ')}`}`;

        if (parentProposal) {
          chatProposals.dismiss(parentProposal.id);
        }
        const proposal = chatProposals.add({
          session: sim.session,
          ticket: sim.ticket,
          anchorRef: sim.anchorRef,
          kind: 'trial_edit',
          summary,
          reason,
          edit: sim.edit,
          edits,
          parentProposalId: parentProposal?.id,
          sourceSessionId: sourceSessionId ?? parentProposal?.sourceSessionId,
          planSnapshot: sim.plan,
          pendingCollisionsCount: sim.pendingCollisions.length,
          readyToAdopt: sim.readyToAdopt,
          metricsDiff: cumulativeMetricsDiff,
          warning: sim.warning,
          degradations: afterDeg,
          previewPngBase64: sim.previewPngBase64,
        });
        const workbenchUrl = `/pcb-layout?session=${encodeURIComponent(sim.session)}&proposal=${encodeURIComponent(proposal.id)}`;
        const afterGeom = projectAnchorRelativeGeometry(sim.scene, sim.afterReview);
        const touchedRefs = new Set(editRefs(sim.edit));
        const updated_parts_geometry = afterGeom
          ? sim.afterReview.moves
              .filter((m) => touchedRefs.has(m.ref))
              .map((m) => {
                const g = afterGeom.moves_by_ref.get(m.ref);
                return {
                  ref: m.ref,
                  rotation: m.rotation,
                  mm: Math.round(m.mm * 100) / 100,
                  ...(g ? { center_mm: g.center_mm, size_mm: g.size_mm, bounds_mm: g.bounds_mm } : {}),
                };
              })
          : [];
        sendJson(200, {
          ok: true,
          proposal_id: proposal.id,
          parent_proposal_id: parentProposal?.id ?? null,
          step_count: edits.length,
          session: sim.session,
          ticket: sim.ticket,
          anchor_ref: sim.anchorRef,
          workbench_url: workbenchUrl,
          edit: sim.edit,
          edits,
          updated_parts_geometry,
          ready_to_adopt: sim.readyToAdopt,
          pending_collisions_count: sim.pendingCollisions.length,
          pending_collisions: sim.pendingCollisions,
          summary,
          warning: sim.warning ?? null,
          metrics_diff: cumulativeMetricsDiff,
          step_metrics_diff: stepMetricsDiff,
          degradations_before: beforeDeg,
          degradations_after: afterDeg,
          preview_png_base64: sim.previewPngBase64,
          note: sim.readyToAdopt
            ? '✅ 本步已落位且全部碰撞已清零！方案已满足写板间距规范：可继续链式优化，或调用 eda_pcb_preview_copper({ ticket, proposal_id }) 核验 M4b 同层补引线。'
            : `本步已自由落位（暂存整理中，尚有 ${sim.pendingCollisions.length} 处临时重叠待收尾消除）。请继续传入 chain_from_proposal_id 挪开冲突邻件或按 pending_collisions 中的 nearest_free_offsets_mm 消碰；全部清零后再核验 M4b 补引线。`,
        });
      } catch (e) {
        if (e instanceof SnapCollisionError) {
          sendJson(400, {
            ok: false,
            collision: true,
            status: 'collision_rejected',
            error: e.message,
            failed_step: e.diagnosis?.failedStep ?? null,
            part_geometry: e.diagnosis?.partGeometry ?? null,
            blockers: e.diagnosis?.blockers ?? [],
            nearest_free_offsets_mm: e.diagnosis?.nearestFreeOffsets ?? [],
            note:
              e.diagnosis?.nearestFreeOffsets.length
                ? '沙盒碰撞拒收（未生成候选）。请直接从 nearest_free_offsets_mm 中选用合法 (rightMm, upMm) 偏移，或先用 swap / batch 移开 blockers 中的相邻器件，不要盲猜坐标。'
                : '沙盒碰撞拒收（附近 6mm 无直达空位）。请优先尝试 swap 互换，或先移开 blockers 中的邻件再腾出空间。',
          });
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        const latestTicket = /已过期|不存在|失效/.test(msg) ? pcbLayout.getLatestTicketForSession() : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket ? { latest_ticket: latestTicket } : {}),
        });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/preview-copper' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        const choice =
          body.choice === 'translation' || body.choice === 'before' ? body.choice : 'best';
        const proposalId =
          typeof body.proposal_id === 'string' && body.proposal_id.trim()
            ? body.proposal_id.trim()
            : undefined;
        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return;
        }
        const targetProposal = proposalId ? chatProposals.get(proposalId) : null;
        if (proposalId && (!targetProposal || targetProposal.ticket !== ticket)) {
          sendJson(400, { ok: false, error: 'proposal_id 无效、已过期或不属于当前 ticket' });
          return;
        }
        const planOverride =
          targetProposal && targetProposal.planSnapshot
            ? (targetProposal.planSnapshot as Parameters<typeof pcbLayout.previewCopperForPlan>[1])
            : undefined;
        if (planOverride) {
          const remaining = pcbLayout.auditProposalPlan(ticket, planOverride);
          if (remaining.length > 0) {
            sendJson(400, {
              ok: false,
              collisions_remaining: true,
              error: `该候选方案仍有 ${remaining.length} 处临时重叠未消除（${remaining.map((c) => c.ref).slice(0, 4).join('、')}），请先继续链式调整将碰撞清零后再执行 M4b 补引线核验`,
              pending_collisions_count: remaining.length,
              pending_collisions: remaining,
            });
            return;
          }
        }
        const preview = (await pcbLayout.previewCopperForPlan(ticket, planOverride, choice)) as {
          segments: Array<{ id: string; net: string; status: string; widthMm?: number; reason?: string }>;
          exits: number;
          unresolvedExits: number;
          widthMm: number;
          padMm: number;
          trackMm: number;
          edgeMm: number;
          effectiveChoice?: 'best' | 'translation' | 'before';
        };
        const proposed = preview.segments.filter((s) => s.status === 'proposed');
        const unsupported = preview.segments.filter((s) => s.status === 'unsupported');
        const proposedNets = [...new Set(proposed.map((s) => s.net))];
        if (targetProposal) {
          chatProposals.attachCopper(targetProposal.id, {
            proposedCount: proposed.length,
            unsupportedCount: unsupported.length,
            exits: preview.exits,
            unresolvedExits: preview.unresolvedExits,
            proposedNets,
            widthMm: preview.widthMm,
            checkedAt: Date.now(),
          });
        }
        sendJson(200, {
          ok: true,
          ticket,
          choice: preview.effectiveChoice ?? choice,
          proposal_id: targetProposal?.id ?? null,
          read_only: true,
          rules_mm: {
            width: preview.widthMm,
            pad_clearance: preview.padMm,
            track_clearance: preview.trackMm,
            edge_clearance: preview.edgeMm,
          },
          proposed_count: proposed.length,
          unsupported_count: unsupported.length,
          exits: preview.exits,
          unresolved_exits: preview.unresolvedExits,
          proposed_nets: proposedNets,
          unsupported_items: unsupported.map((s) => ({ net: s.net, reason: s.reason ?? '需人工核实' })),
          note: targetProposal
            ? '已完成该多步试排方案的 3D 实体补引线核验（已同步附加到工作台待审卡片），未向画布写入铜线。'
            : '仅做 3D 实体可核验铜线预估，未向画布写入铜线。',
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession()
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket
            ? {
                latest_ticket: latestTicket,
                hint: '当前工作台已有更新后的 live ticket，可调用 eda_pcb_inspect_selection({ ticket: latest_ticket }) 同步后继续。',
              }
            : {}),
        });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/voxel-map' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        const choice =
          body.choice === 'translation' || body.choice === 'before' ? body.choice : 'best';
        const proposalId =
          typeof body.proposal_id === 'string' && body.proposal_id.trim()
            ? body.proposal_id.trim()
            : undefined;
        const rawCellMm = typeof body.cell_mm === 'number' && Number.isFinite(body.cell_mm) ? body.cell_mm : 0.5;
        const coarseCellNm = Math.round(Math.max(0.25, Math.min(2.0, rawCellMm)) * 1e6);
        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return;
        }
        const targetProposal = proposalId ? chatProposals.get(proposalId) : null;
        if (proposalId && (!targetProposal || targetProposal.ticket !== ticket)) {
          sendJson(400, { ok: false, error: 'proposal_id 无效、已过期或不属于当前 ticket' });
          return;
        }
        const planOverride =
          targetProposal && targetProposal.planSnapshot
            ? (targetProposal.planSnapshot as Parameters<typeof pcbLayout.previewCopperForPlan>[1])
            : undefined;
        const preview = await pcbLayout.previewCopperForPlan(ticket, planOverride, choice, {
          withMap: true,
          coarseCellNm,
        });
        if (!preview.coarseMap) {
          sendJson(500, {
            ok: false,
            error: preview.rustError
              ? `Rust 3D 体素引擎执行失败：${preview.rustError}`
              : 'Rust 3D 体素引擎不可用，无法导出三维字符矩阵',
          });
          return;
        }
        const proposed = preview.segments.filter((s) => s.status === 'proposed');
        const unresolved = preview.segments
          .filter((s) => s.status === 'unsupported')
          .map((s) => ({
            conn: `${s.fromRef}${s.fromPin ? '.' + s.fromPin : ''}->${s.toRef ?? ''}${s.toPin ? '.' + s.toPin : ''}`,
            net: s.net,
            reason: s.reason ?? '需人工核实',
          }));
        const formatted = formatVoxelMapForLlm(preview.coarseMap, {
          proposedTracks: proposed.length,
          proposedVias: preview.vias.length,
          unresolved,
          proposedNets: [...new Set(proposed.map((s) => s.net))],
          activeHintsCount: pcbLayout.getTicketRouteHints(ticket).length,
          segments: preview.segments,
          vias: preview.vias,
        });
        sendJson(200, {
          ok: true,
          ticket,
          proposal_id: targetProposal?.id ?? null,
          read_only: true,
          ...formatted,
          tip: '结合各层 ASCII 矩阵坐标 (col, row)，调用 eda_pcb_voxel_plan 即可按格挪动器件、为未连通网络涂走线走廊 (corridor) 或指定全层可打孔点 (v -> via)。',
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession()
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket ? { latest_ticket: latestTicket } : {}),
        });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/voxel-plan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        const proposalId =
          typeof body.proposal_id === 'string' && body.proposal_id.trim()
            ? body.proposal_id.trim()
            : undefined;
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        const sourceSessionId =
          typeof body.source_session_id === 'string' && body.source_session_id.trim()
            ? body.source_session_id.trim()
            : undefined;
        const rawCellMm = typeof body.cell_mm === 'number' && Number.isFinite(body.cell_mm) ? body.cell_mm : 0.5;
        const coarseCellNm = Math.round(Math.max(0.25, Math.min(2.0, rawCellMm)) * 1e6);
        const clearHints = body.clear_hints === true;
        const rawPartMoves = Array.isArray(body.part_moves) ? (body.part_moves as GridPartMoveInput[]) : [];
        const rawRouteHints = Array.isArray(body.route_hints) ? (body.route_hints as GridRouteHintInput[]) : [];

        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return;
        }
        if (!clearHints && !rawPartMoves.length && !rawRouteHints.length) {
          sendJson(400, {
            ok: false,
            error:
              '请提供 part_moves（建议每次 2~5 颗件，不要同时混塞 route_hints）或单独提供 route_hints / clear_hints: true',
          });
          return;
        }
        const parentProposal = proposalId ? chatProposals.get(proposalId) : null;
        if (proposalId && (!parentProposal || parentProposal.ticket !== ticket)) {
          sendJson(400, { ok: false, error: 'proposal_id 无效、已过期或不属于当前 ticket' });
          return;
        }
        const basePlanOverride =
          parentProposal && parentProposal.planSnapshot
            ? (parentProposal.planSnapshot as Parameters<typeof pcbLayout.simulateTicketEdit>[3])
            : undefined;

        // 1. Obtain the exact coarse map coordinate frame matching the current state
        const framePreview = await pcbLayout.previewCopperForPlan(ticket, basePlanOverride, 'best', {
          withMap: true,
          coarseCellNm,
        });
        if (!framePreview.coarseMap) {
          sendJson(500, {
            ok: false,
            error: framePreview.rustError
              ? `Rust 3D 体素引擎执行失败：${framePreview.rustError}`
              : 'Rust 3D 体素引擎不可用',
          });
          return;
        }
        const frameMap = framePreview.coarseMap;

        // 2. Apply discrete grid part moves if requested (through the exact same non-Klotski staging path)
        let activeProposal = parentProposal;
        let nextPlan = basePlanOverride;
        let pendingCollisions: Awaited<ReturnType<typeof pcbLayout.simulateTicketEdit>>['pendingCollisions'] = [];
        let readyToAdopt = true;
        let metricsDiff: ReturnType<typeof diffReviewMetrics> | undefined;

        if (rawPartMoves.length > 0) {
          const ctx = pcbLayout.getTicketContext(ticket);
          if (!ctx) {
            sendJson(400, { ok: false, error: '预览票据已过期，请先调用 eda_pcb_inspect_selection' });
            return;
          }
          const partCentersByRef = new Map<string, { xNm: number; yNm: number }>();
          const currentMoves = (basePlanOverride ?? ctx.plan).moves;
          for (const m of currentMoves) {
            const p = ctx.scene.parts.find((x) => x.id === m.id);
            if (p) {
              partCentersByRef.set(m.ref.toUpperCase(), {
                xNm: p.xNm + m.dxNm,
                yNm: p.yNm + m.dyNm,
              });
            }
          }
          const edit = translateGridPartMoves(frameMap, rawPartMoves, partCentersByRef);
          if (edit) {
            const sim = await pcbLayout.simulateTicketEdit(ticket, edit, undefined, basePlanOverride);
            nextPlan = sim.plan;
            pendingCollisions = sim.pendingCollisions;
            readyToAdopt = sim.readyToAdopt;
            const priorEdits = parentProposal?.edits ?? (parentProposal?.edit ? [parentProposal.edit] : []);
            const edits = [...priorEdits, sim.edit];
            const cumulativeMetricsDiff = diffReviewMetrics(
              extractReviewMetrics(sim.ticketBaselineReview),
              extractReviewMetrics(sim.afterReview),
            );
            metricsDiff = cumulativeMetricsDiff;
            const simPartNames = new Map(
              sim.scene.parts.filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
            );
            const afterDeg = detectLayoutDegradations(sim.afterReview, sim.brief, sim.constraints, simPartNames);
            const summary = `${edits.length > 1 ? `[${edits.length} 步联动] ` : ''}${reason || `${sim.anchorRef} 3D 网格规划微调`}`;
            if (parentProposal) chatProposals.dismiss(parentProposal.id);
            activeProposal = chatProposals.add({
              session: sim.session,
              ticket: sim.ticket,
              anchorRef: sim.anchorRef,
              kind: 'trial_edit',
              summary,
              reason,
              edit: sim.edit,
              edits,
              parentProposalId: parentProposal?.id,
              sourceSessionId: sourceSessionId ?? parentProposal?.sourceSessionId,
              planSnapshot: sim.plan,
              pendingCollisionsCount: sim.pendingCollisions.length,
              readyToAdopt: sim.readyToAdopt,
              metricsDiff: cumulativeMetricsDiff,
              warning: sim.warning,
              degradations: afterDeg,
              previewPngBase64: sim.previewPngBase64,
            });
          }
        }

        // 3. Apply 3D voxel routing hints (corridors / preferred vias / keepouts) directly to the live ticket
        const translatedHints = translateGridRouteHints(frameMap, rawRouteHints);
        let activeHintsCount = pcbLayout.getTicketRouteHints(ticket).length;
        if (clearHints && translatedHints.length === 0) {
          activeHintsCount = pcbLayout.setTicketRouteHints(ticket, [], 'clear').length;
        } else if (clearHints && translatedHints.length > 0) {
          activeHintsCount = pcbLayout.setTicketRouteHints(ticket, translatedHints, 'replace').length;
        } else if (translatedHints.length > 0) {
          activeHintsCount = pcbLayout.setTicketRouteHints(ticket, translatedHints, 'append').length;
        }

        // 4. Immediately re-run Rust 3D routing + export updated 3D character matrix
        const afterPreview = await pcbLayout.previewCopperForPlan(ticket, nextPlan, 'best', {
          withMap: true,
          coarseCellNm,
        });
        const proposed = afterPreview.segments.filter((s) => s.status === 'proposed');
        const unresolved = afterPreview.segments
          .filter((s) => s.status === 'unsupported')
          .map((s) => ({
            conn: `${s.fromRef}${s.fromPin ? '.' + s.fromPin : ''}->${s.toRef ?? ''}${s.toPin ? '.' + s.toPin : ''}`,
            net: s.net,
            reason: s.reason ?? '需人工核实',
          }));
        const proposedNets = [...new Set(proposed.map((s) => s.net))];

        if (activeProposal && readyToAdopt) {
          chatProposals.attachCopper(activeProposal.id, {
            proposedCount: proposed.length,
            unsupportedCount: unresolved.length,
            exits: afterPreview.exits,
            unresolvedExits: afterPreview.unresolvedExits,
            proposedNets,
            widthMm: afterPreview.widthMm,
            checkedAt: Date.now(),
          });
        }

        const formatted = afterPreview.coarseMap
          ? formatVoxelMapForLlm(afterPreview.coarseMap, {
              proposedTracks: proposed.length,
              proposedVias: afterPreview.vias.length,
              unresolved,
              proposedNets,
              activeHintsCount,
              segments: afterPreview.segments,
              vias: afterPreview.vias,
            })
          : null;

        sendJson(200, {
          ok: true,
          ticket,
          proposal_id: activeProposal?.id ?? null,
          ready_to_adopt: readyToAdopt,
          pending_collisions_count: pendingCollisions.length,
          pending_collisions: pendingCollisions,
          ...(metricsDiff ? { metrics_diff: metricsDiff } : {}),
          hints_applied: translatedHints.length,
          active_hints_count: activeHintsCount,
          ...(formatted ?? {}),
          note:
            pendingCollisions.length > 0
              ? `已完成 3D 网格规划更新（尚有 ${pendingCollisions.length} 处临时重叠，请继续按网格挪开冲突邻件清零碰撞）。`
              : unresolved.length === 0
                ? `✅ 3D 网格规划已生效且全部 ${proposed.length} 段铜线（${afterPreview.vias.length} 过孔）已 0 冲突连通！工作台「3. 走线」已同步使用本次三维走廊规划。`
                : `已完成 3D 网格重算：连通 ${proposed.length} 段（${afterPreview.vias.length} 过孔），仍有 ${unresolved.length} 处未连通（已在矩阵标 !），可继续涂 corridor 或在 v 格点放 via 引导。`,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession()
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket ? { latest_ticket: latestTicket } : {}),
        });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/constraints' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd')?.trim() || resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(200, { ok: true, cwd: null, constraints: null });
          return;
        }
        sendJson(200, { ok: true, cwd, constraints: readPcbConstraints(cwd) });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/constraints' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd（且当前未检测到活动工程）' });
          return;
        }
        const action = typeof body.action === 'string' ? body.action : 'read';
        if (action === 'read') {
          sendJson(200, { ok: true, cwd, constraints: readPcbConstraints(cwd) });
          return;
        }
        if (action === 'upsert') {
          const patch: PcbConstraintsPatch = {
            ...(Array.isArray(body.locked_refs) ? { locked_refs: body.locked_refs } : {}),
            ...(Array.isArray(body.assembly_clearances) ? { assembly_clearances: body.assembly_clearances } : {}),
            ...(Array.isArray(body.protected_exits) ? { protected_exits: body.protected_exits } : {}),
            ...(Array.isArray(body.priority_targets) ? { priority_targets: body.priority_targets } : {}),
            ...(Array.isArray(body.pin_name_overrides) ? { pin_name_overrides: body.pin_name_overrides } : {}),
          };
          const saved = upsertPcbConstraints(cwd, patch);
          sendJson(200, { ok: true, cwd, path: saved.path, constraints: saved.constraints });
          return;
        }
        if (action === 'remove') {
          const removal: PcbConstraintsRemoval = {
            ...(Array.isArray(body.locked_refs) ? { locked_refs: body.locked_refs } : {}),
            ...(Array.isArray(body.assembly_clearances) ? { assembly_clearances: body.assembly_clearances } : {}),
            ...(Array.isArray(body.protected_exits) ? { protected_exits: body.protected_exits } : {}),
            ...(Array.isArray(body.priority_targets) ? { priority_targets: body.priority_targets } : {}),
            ...(Array.isArray(body.pin_name_overrides) ? { pin_name_overrides: body.pin_name_overrides } : {}),
          };
          const saved = removePcbConstraints(cwd, removal);
          sendJson(200, { ok: true, cwd, path: saved.path, constraints: saved.constraints });
          return;
        }
        sendJson(400, { ok: false, error: `不支持的约束操作：${action}` });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/export-module-digest' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        let ticket = typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : '';
        if (!ticket) {
          const sessions = await listPcbGuiSessions(bridge);
          const requested =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          const picked = requested
            ? sessions.find((s) => s.id === requested)
            : sessions.length === 1
              ? sessions[0]
              : undefined;
          if (!picked) {
            sendJson(400, { ok: false, error: '缺少 ticket 且无法唯一确定活动 PCB 窗口' });
            return;
          }
          const preview = (await pcbLayout({
            action: 'preview',
            session: picked.id,
            compare: true,
            discover: true,
          })) as { ticket?: string | null };
          if (!preview.ticket) {
            sendJson(400, { ok: false, error: '当前选区未能生成有效局部快照' });
            return;
          }
          ticket = preview.ticket;
        }
        const ctx = pcbLayout.getTicketContext(ticket);
        if (!ctx) {
          sendJson(400, { ok: false, error: '预览票据已过期，请先调用 eda_pcb_inspect_selection' });
          return;
        }
        const brief = ctx.brief ?? readPcbBrief(cwd);
        const constraints = ctx.constraints ?? readPcbConstraints(cwd);
        const moduleId =
          (typeof body.module_id === 'string' && body.module_id.trim()) ||
          brief?.modules.find((m) =>
            m.anchor_refs.some((r) => r.toUpperCase() === ctx.review.anchor.ref.toUpperCase()),
          )?.id ||
          `mod_${ctx.review.anchor.ref.toLowerCase()}`;
        let copper = null;
        if (body.include_copper === true) {
          try {
            copper = (await pcbLayout({ action: 'copper', ticket, choice: 'best' })) as Parameters<
              typeof buildModuleDigestFromReview
            >[0]['copper'];
          } catch {
            /* best-effort copper check */
          }
        }
        const extraNotes = Array.isArray(body.human_notes)
          ? body.human_notes.filter((x): x is string => typeof x === 'string')
          : [];
        const digest = buildModuleDigestFromReview({
          moduleId,
          anchorLayer: ctx.anchorLayer,
          review: ctx.review,
          brief,
          constraints,
          copper,
          extraNotes,
        });
        const saved = savePcbModuleDigest(cwd, digest);
        sendJson(200, {
          ok: true,
          module_id: saved.digest.module_id,
          anchor_ref: saved.digest.anchor_ref,
          yaml_path: saved.yamlPath,
          relative_path: saved.relativePath,
          occupied_bbox_mm: saved.digest.occupied_bbox_mm,
          exit_port_count: saved.digest.exit_ports.length,
          local_copper_status: saved.digest.local_copper_status,
          total_digests_in_project: listPcbModuleDigests(cwd).length,
          yaml_preview: saved.yamlText,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/proposals' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const session = reqUrl.searchParams.get('session')?.trim() || undefined;
        const proposals = chatProposals.list(session).map((p) => ({
          id: p.id,
          session: p.session,
          ticket: p.ticket,
          anchorRef: p.anchorRef,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
          kind: p.kind,
          summary: p.summary,
          reason: p.reason,
          edit: p.edit,
          edits: p.edits ?? (p.edit ? [p.edit] : []),
          stepCount: (p.edits ?? (p.edit ? [p.edit] : [])).length,
          sourceSessionId: p.sourceSessionId,
          pendingCollisionsCount: p.pendingCollisionsCount ?? 0,
          readyToAdopt: p.readyToAdopt !== false && (p.pendingCollisionsCount ?? 0) === 0,
          copperSummary: p.copperSummary,
          metricsDiff: p.metricsDiff,
          warning: p.warning,
          degradations: p.degradations,
          hasPreviewImage: Boolean(p.previewPngBase64),
        }));
        sendJson(200, { ok: true, proposals });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/proposals/dismiss' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        if (!id) {
          sendJson(400, { ok: false, error: '缺少提案 id' });
          return;
        }
        const ok = body.applied === true ? chatProposals.markApplied(id) : chatProposals.dismiss(id);
        sendJson(200, { ok, id });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/topology-matrix' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const brief = readPcbBrief(cwd);
        if (!brief) {
          sendJson(400, { ok: false, error: '尚未生成 .eda-agent/pcb-brief.yaml，请先运行 Stage 1 交接建档 (pcb_handoff)' });
          return;
        }
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(bridge, withCanvasLock, requestedSession);
            scene = snap.scene;
          } catch {
            /* best-effort live PCB read */
          }
        }
        const matrix = computeTopologyMatrix(brief, scene);
        sendJson(200, {
          ok: true,
          project_name: brief.project_name,
          has_existing_floorplan: Boolean(readPcbFloorplan(cwd)),
          ...matrix,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/floorplan/preview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        const brief = cwd ? readPcbBrief(cwd) : null;
        const payload =
          typeof body.floorplan_yaml === 'string'
            ? (await import('yaml')).parse(body.floorplan_yaml)
            : body.floorplan;
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(bridge, withCanvasLock, requestedSession);
            scene = snap.scene;
          } catch {
            /* offline floorplan preview is fine without live PCB */
          }
        }
        const preview = previewFloorplanPlacement(payload, brief, scene);
        sendJson(200, { ok: true, ...preview });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/floorplan/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const payload =
          typeof body.floorplan_yaml === 'string'
            ? (await import('yaml')).parse(body.floorplan_yaml)
            : body.floorplan;
        const brief = readPcbBrief(cwd);
        const check = previewFloorplanPlacement(payload, brief, null);
        if (!check.valid && body.force !== true) {
          sendJson(400, {
            ok: false,
            error: '整板规划存在阻断性几何冲突（分区超板框/重叠或主件过近），未落盘',
            issues: check.issues,
          });
          return;
        }
        const saved = savePcbFloorplan(cwd, payload);
        sendJson(200, {
          ok: true,
          yaml_path: saved.yamlPath,
          md_path: saved.mdPath,
          zone_count: saved.floorplan.zones.length,
          anchor_count: saved.floorplan.anchors.length,
          power_tree_count: saved.floorplan.power_tree.length,
          proposed_macro_crossings: check.proposed_macro_crossings,
          warnings: check.issues.filter((i) => i.severity === 'warn'),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/module-digests/load' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const brief = readPcbBrief(cwd);
        const floorplan = readPcbFloorplan(cwd);
        const loaded = loadCompressedModuleDigests(cwd, brief, floorplan);
        sendJson(200, { ok: true, ...loaded });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/trunk-route/preview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const brief = readPcbBrief(cwd);
        const floorplan = readPcbFloorplan(cwd);
        const result = previewInterModuleTrunks({
          workspaceDir: cwd,
          brief,
          floorplan,
          saveSummary: body.save_summary !== false,
        });
        sendJson(200, { ok: true, ...result });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/full-audit' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(bridge, withCanvasLock, requestedSession);
            scene = snap.scene;
          } catch {
            /* offline contract audit still works without live PCB */
          }
        }
        let officialDrc: OfficialDrcInput | null = null;
        if (body.include_official_drc !== false && bridge.getContext().connected) {
          try {
            const rawDrc = await bridge.callEda('pcb_Drc.check', [false, false, true], 25000);
            if (typeof rawDrc === 'boolean') {
              officialDrc = {
                passed: rawDrc,
                errorCount: rawDrc ? 0 : 1,
                summary: rawDrc ? '嘉立创官方 PCB DRC 通过' : '嘉立创官方 PCB DRC 检出违规，请在客户端 DRC 面板查看明细',
              };
            } else if (Array.isArray(rawDrc)) {
              const errors = rawDrc.filter(
                (item) =>
                  item &&
                  typeof item === 'object' &&
                  String((item as Record<string, unknown>).type ?? 'error').toLowerCase() !== 'warning',
              );
              const warnings = rawDrc.length - errors.length;
              officialDrc = {
                passed: errors.length === 0,
                errorCount: errors.length,
                warningCount: warnings,
                summary: `官方 PCB DRC：${errors.length} 错误 / ${warnings} 警告`,
              };
            }
          } catch {
            /* best-effort official PCB DRC */
          }
        }
        const report = runPcbFullAudit({
          workspaceDir: cwd,
          scene,
          officialDrc,
        });
        sendJson(200, { ok: true, ...report });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/rust-core/status' && req.method === 'GET') {
      sendJson(200, { ok: true, ...getRustCoreStatus() });
      return;
    }

    if (urlPath === '/api/eda/pcb/layout') {
      // Server-to-server only. Do not inherit the legacy wildcard CORS policy.
      res.removeHeader('Access-Control-Allow-Origin');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'POST' || req.headers.origin !== undefined || req.headers['x-pinion-pcb'] !== '1' ||
          !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
        sendJson(403, { ok: false, error: '仅接受 Pinion 本地请求' });
        return;
      }
      let layoutAction = '?';
      try {
        const bodyObj = requestObject(await readJsonBody());
        layoutAction = typeof bodyObj.action === 'string' ? bodyObj.action : '?';
        if (bodyObj.action === 'adoptProposal') {
          if (Object.keys(bodyObj).some((k) => !['action', 'ticket', 'proposalId'].includes(k))) {
            throw new Error('不接受额外参数或外部位移');
          }
          const ticket = requestString(bodyObj.ticket, 'ticket').trim();
          const proposalId = requestString(bodyObj.proposalId, 'proposalId').trim();
          const proposal = chatProposals.get(proposalId);
          if (!proposal || proposal.ticket !== ticket || !proposal.planSnapshot) {
            throw new Error('该候选方案已过期或与当前预览票据不匹配，请重新生成');
          }
          const result = pcbLayout.adoptProposalPlan(
            ticket,
            proposal.planSnapshot as Parameters<typeof pcbLayout.adoptProposalPlan>[1],
            proposal.edit,
          );
          chatProposals.markApplied(proposal.id);
          sendJson(200, { ok: true, ...result });
          return;
        }
        const result = await pcbLayout(bodyObj);
        sendJson(200, { ok: true, ...result });
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        console.warn(`[pcb/layout] action=${layoutAction} failed: ${errMsg}`);
        sendJson(400, { ok: false, error: errMsg });
      }
      return;
    }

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
              ref: typeof body.ref === 'string' ? body.ref : undefined,
              neighbor_refs: Array.isArray(body.neighbor_refs)
                ? body.neighbor_refs.filter((r): r is string => typeof r === 'string')
                : undefined,
              margin: typeof body.margin === 'number' && Number.isFinite(body.margin) ? body.margin : undefined,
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
        // 确保经验 Skill 硬锚点挂载已注册（幂等，< 0.5ms 内存匹配）
        registerPartPitfallMatcher((parts) => getLessonSkillStore().matchParts(parts));
        const body = await readJsonBody();
        const result = await searchParts(bridge, {
          query: typeof body.query === 'string' ? body.query : undefined,
          lcsc_ids: Array.isArray(body.lcsc_ids) ? body.lcsc_ids.map(String) : undefined,
          package: typeof body.package === 'string' ? body.package : undefined,
          basic_only: body.basic_only === true,
          in_stock_only: body.in_stock_only === true,
          limit: typeof body.limit === 'number' ? body.limit : 6,
          inspect_eda_lib: body.inspect_eda_lib === true,
          ...(typeof body.include_radar === 'boolean' ? { include_radar: body.include_radar } : {}),
          ...(typeof body.radar_limit === 'number' ? { radar_limit: body.radar_limit } : {}),
        });
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/query' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const catalog = getLcscCatalogStore();
        const memory = getPartsMemoryService();
        const lessons = getLessonSkillStore();

        const rawFilters = Array.isArray(body.filters) ? (body.filters as Array<Record<string, unknown>>) : [];
        const filters: CatalogParamFilter[] = rawFilters
          .filter((f) => f && typeof f.param === 'string' && typeof f.op === 'string' && f.value !== undefined)
          .map((f) => ({
            param: String(f.param),
            op: String(f.op) as CatalogParamFilter['op'],
            value: typeof f.value === 'number' ? f.value : String(f.value),
          }));

        const ALLOWED_SCOPES = new Set<CatalogQueryScope>([
          'all',
          'private',
          'pinned',
          'verified',
          'candidate',
          'blacklisted',
        ]);
        const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'all';
        const scope: CatalogQueryScope = ALLOWED_SCOPES.has(rawScope as CatalogQueryScope)
          ? (rawScope as CatalogQueryScope)
          : 'all';
        const excludeBlacklisted = body.exclude_blacklisted === true;

        const queryLimit = typeof body.limit === 'number' ? body.limit : 10;
        const qRes = catalog.queryCatalog({
          scope,
          exclude_blacklisted: excludeBlacklisted,
          catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
          series_id: typeof body.series_id === 'string' ? body.series_id : undefined,
          query: typeof body.query === 'string' ? body.query : undefined,
          package: typeof body.package === 'string' ? body.package : undefined,
          basic_only: body.basic_only === true,
          in_stock_only: body.in_stock_only === true,
          filters,
          sort_by: typeof body.sort_by === 'string' ? body.sort_by : undefined,
          sort_dir: body.sort_dir === 'asc' || body.sort_dir === 'desc' ? body.sort_dir : undefined,
          dedupe_series: body.dedupe_series !== false,
          limit: queryLimit,
        });

        // 当用户传了语义/型号 query 且词法命中不足时，融合全库预存向量（仅在 scope='all' 下启用，严格锁品类、0 模型 vec-to-vec <1ms + 自由文本向量）
        // 规则：精确 C 编号、显式 series_id 家族筛选、硬数值 filter 或私有 scope 下不做公有向量补塞，避免噪音干扰
        const rawQueryStr = typeof body.query === 'string' ? body.query.trim() : '';
        const isExactLcscQuery = /^C\d{3,}$/i.test(rawQueryStr);
        const explicitSeriesFilter = typeof body.series_id === 'string' && body.series_id.trim().length > 0;
        const vectorFusionByLcsc = new Map<string, { score: number; mode?: string }>();
        if (
          scope === 'all' &&
          rawQueryStr &&
          !isExactLcscQuery &&
          !explicitSeriesFilter &&
          qRes.results.length < queryLimit &&
          filters.length === 0
        ) {
          try {
            const catPrefixes = resolveCatalogPrefixes(typeof body.catalog === 'string' ? body.catalog : undefined);
            const distinctLexCats = Array.from(
              new Set(qRes.results.map((r) => r.catalog_code).filter(Boolean)),
            );
            const hasNaturalLanguage = /[\u4e00-\u9fa5]|\s/.test(rawQueryStr);
            const singleLexCat = distinctLexCats.length === 1 ? distinctLexCats[0] : undefined;
            const targetCatCode =
              catPrefixes.length === 1 && catPrefixes[0].length >= 6
                ? catPrefixes[0]
                : singleLexCat;

            // 短纯型号串若跨多品类命中（如搜 "9013" 同时出 LDO + BJT），不跑无分区自由向量，避免跨品类噪音
            const shouldFuseVectors =
              qRes.results.length === 0 ||
              Boolean(targetCatCode) ||
              catPrefixes.length > 0 ||
              hasNaturalLanguage;

            if (shouldFuseVectors) {
              const primaryAnchor =
                singleLexCat && qRes.results.length > 0 ? qRes.results[0] : undefined;
              const vecRefs = await memory.searchVectorSeriesRefs({
                query: rawQueryStr,
                catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
                catalogCode: targetCatCode,
                ...(primaryAnchor
                  ? {
                      anchorSeriesId: primaryAnchor.series_id,
                      anchorLcscId: primaryAnchor.lcsc_id,
                      anchorMpn: primaryAnchor.model,
                      excludeSeriesId: primaryAnchor.series_id,
                    }
                  : {}),
                limit: Math.min(12, Math.max(6, queryLimit - qRes.results.length)),
              });

              const seenIds = new Set(qRes.results.map((r) => r.lcsc_id));
              const seenSeries = new Set(qRes.results.map((r) => r.series_id).filter(Boolean));
              const pkgNeedle = typeof body.package === 'string' ? body.package.trim().toLowerCase() : '';
              const maxAppend =
                qRes.results.length === 0
                  ? queryLimit
                  : Math.min(6, queryLimit - qRes.results.length);
              let appended = 0;

              for (const hit of vecRefs) {
                if (appended >= maxAppend || qRes.results.length >= queryLimit) break;
                if (seenSeries.has(hit.series_id)) continue;
                // 有词法精确命中时提高阈值，确保只融合高置信度同族/跨厂平替（如 TPRT9013 → RT9013 0.94）
                const minScore =
                  qRes.results.length === 0
                    ? 0.45
                    : hit.mode === 'vec_to_vec'
                      ? 0.82
                      : 0.65;
                if (hit.score < minScore) continue;

                // 从该系列下挑最符合封装/库别/库存过滤条件的代表料（不因默认 rep 封装不同而漏掉整族）
                const seriesMembers = catalog.getSeriesMembers(hit.series_id, undefined, 12);
                const candidates =
                  seriesMembers.length > 0
                    ? seriesMembers
                    : [catalog.getPart(hit.rep_lcsc_id)].filter((x): x is NonNullable<typeof x> => Boolean(x));
                const picked = candidates.find((rep) => {
                  if (seenIds.has(rep.lcsc_id)) return false;
                  if (excludeBlacklisted && rep.blacklisted) return false;
                  if (targetCatCode && rep.catalog_code !== targetCatCode) return false;
                  if (pkgNeedle && !rep.package.toLowerCase().includes(pkgNeedle)) return false;
                  if (body.basic_only === true && rep.library_type !== 'basic' && rep.library_type !== 'preferred') {
                    return false;
                  }
                  if (body.in_stock_only === true && rep.stock <= 0) return false;
                  return true;
                });
                if (!picked) continue;
                seenIds.add(picked.lcsc_id);
                seenSeries.add(hit.series_id);
                qRes.results.push(picked);
                vectorFusionByLcsc.set(picked.lcsc_id, { score: hit.score, mode: hit.mode });
                appended += 1;
              }
            }
          } catch {
            // 语义补召回降级静默忽略
          }
        }

        // 叠加私有 parts_memory 验证态、手册留档结论与经验硬锚点
        const memStore = memory.getStore();
        const warnings = lessons.matchParts(
          qRes.results.map((r) => ({ lcsc_id: r.lcsc_id, mpn: r.model, catalog_code: r.catalog_code })),
        );
        const warnById = new Map<string, string[]>();
        for (const w of warnings) {
          const arr = warnById.get(w.lcsc_id) ?? [];
          arr.push(`[${w.severity}] ${w.title}: ${w.summary}`);
          warnById.set(w.lcsc_id, arr);
        }

        const results = qRes.results.map((r) => {
          const facts = memStore.listDatasheetFacts(r.lcsc_id);
          const paramsObj: Record<string, string> = { ...r.private_params };
          for (const a of r.attrs) {
            paramsObj[a.paramName] = paramsObj[a.paramName]
              ? `${paramsObj[a.paramName]}；${a.valueText}`
              : a.valueText;
          }
          const warnList = warnById.get(r.lcsc_id);
          const vecFusion = vectorFusionByLcsc.get(r.lcsc_id);
          const isPrivate = r.trust_level !== 'catalog' || r.blacklisted;
          const summaryText = r.description
            ? r.description.slice(0, 200)
            : r.private_summary || undefined;
          return {
            lcsc_id: r.lcsc_id,
            mpn: r.model,
            brand: r.brand,
            series_id: r.series_id,
            catalog_code: r.catalog_code,
            catalog_name: r.catalog_name,
            package: r.package,
            library_type: r.library_type,
            stock: r.stock,
            ...(r.unit_price !== null ? { unit_price: r.unit_price } : {}),
            ...(summaryText ? { summary: summaryText } : {}),
            ...(r.description ? { description: r.description } : {}),
            ...(r.value ? { value: r.value } : {}),
            ...(r.datasheet_url ? { datasheet_url: r.datasheet_url } : {}),
            params: paramsObj,
            ...(vecFusion
              ? { match_source: 'vector_fusion' as const, vector_score: vecFusion.score }
              : {}),
            trust_level: r.trust_level,
            blacklisted: r.blacklisted,
            tags: r.tags,
            notes: r.notes,
            private_summary: r.private_summary,
            pins: r.pins,
            projects: r.projects,
            use_count: r.use_count,
            eda_device_uuid: r.eda_device_uuid,
            datasheet_path: r.datasheet_path,
            last_used_at: r.last_used_at,
            created_at: r.created_at,
            updated_at: r.updated_at,
            ...(isPrivate
              ? {
                  memory_overlay: {
                    trust_level: r.trust_level,
                    blacklisted: r.blacklisted,
                    ...(r.notes ? { notes: r.notes } : {}),
                    ...(r.eda_device_uuid ? { eda_device_uuid: r.eda_device_uuid } : {}),
                    use_count: r.use_count,
                  },
                }
              : {}),
            ...(facts.length > 0 ? { datasheet_facts: facts.slice(0, 6) } : {}),
            ...(warnList && warnList.length > 0 ? { pitfall_warning: warnList.join(' | ') } : {}),
          };
        });

        // 无本地 SQL 参数库兜底（仅 scope === 'all' 时启用，私有视图为空绝不越权拉公有商城）：
        // 1) 先查轻量化种子向量库（支持 Lite 免模型 + Standard + Pro 自定义空间）：
        //    前 4 位并发拉取最新实时库存/价格/参数（+ Write-Through），第 5 位起仅出型号与 C 编号（若本地 SQL 恰好存在则附本地参数）！
        // 2) 若种子向量无命中（如零 SQL 查精确阻容 E96 数值 4.99k 0402），直接拼关键词走 pro.lceda.cn 实时查前 4 位 + 后排精简！
        const liveFilterHints = filters
          .map((f) => String(f.value ?? '').trim())
          .filter(Boolean)
          .slice(0, 3)
          .join(' ');
        const liveSeedQuery = [
          rawQueryStr,
          liveFilterHints,
          typeof body.package === 'string' ? body.package.trim() : '',
          !rawQueryStr && typeof body.catalog === 'string' ? body.catalog.trim() : '',
        ]
          .filter(Boolean)
          .join(' ')
          .trim();
        if (scope === 'all' && results.length === 0 && liveSeedQuery) {
          const MAX_LIVE_HYDRATE = 4;
          const hasExactPassiveValueFilter = filters.some((f) => {
            const k = resolveCanonicalKey(f.param, f.param);
            return k === 'resistance' || k === 'capacitance' || k === 'inductance';
          });
          try {
            const vecRefs = hasExactPassiveValueFilter
              ? []
              : await memory.searchVectorSeriesRefs({
                  query: rawQueryStr || liveSeedQuery,
                  catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
                  anchorMpn: rawQueryStr && /^[A-Z0-9_-]{3,24}$/i.test(rawQueryStr) ? rawQueryStr : undefined,
                  limit: Math.min(Math.max(queryLimit, 6), 12),
                });
            if (vecRefs.length > 0) {
              const headRefs = vecRefs.slice(0, MAX_LIVE_HYDRATE);
              const tailRefs = vecRefs.slice(MAX_LIVE_HYDRATE);
              const live = await searchParts(bridge, {
                lcsc_ids: headRefs.map((r) => r.rep_lcsc_id),
                inspect_eda_lib: false,
                include_radar: false,
              });
              const liveByC = new Map(live.results.map((item) => [item.lcsc_id, item]));
              const hydratedHead = headRefs.map((ref) => {
                const item = liveByC.get(ref.rep_lcsc_id);
                if (item) {
                  return {
                    lcsc_id: item.lcsc_id,
                    mpn: item.mpn || ref.display_name || item.lcsc_id,
                    brand: item.brand,
                    series_id: ref.series_id,
                    catalog_code: item.catalog_code || ref.catalog_code || '',
                    catalog_name: item.catalog_name || ref.catalog_name || '',
                    package: item.package,
                    library_type: item.library_type,
                    stock: item.stock ?? 0,
                    price: item.price,
                    hydrated: true,
                    ...(item.eda_device_uuid ? { eda_device_uuid: item.eda_device_uuid } : {}),
                    ...(item.summary ? { summary: item.summary } : {}),
                    params: item.params,
                    ...(item.datasheet_facts ? { datasheet_facts: item.datasheet_facts } : {}),
                    ...(item.pitfall_warning ? { pitfall_warning: item.pitfall_warning } : {}),
                  };
                }
                return {
                  lcsc_id: ref.rep_lcsc_id,
                  mpn: ref.display_name || ref.rep_lcsc_id,
                  series_id: ref.series_id,
                  catalog_code: ref.catalog_code,
                  catalog_name: ref.catalog_name,
                  hydrated: false,
                };
              });
              const lightweightTail = tailRefs.map((ref) => {
                const localPart = catalog.getPart(ref.rep_lcsc_id);
                if (localPart) {
                  const paramsObj: Record<string, string> = {};
                  for (const a of localPart.attrs.slice(0, 8)) {
                    if (!paramsObj[a.paramName]) paramsObj[a.paramName] = a.valueText;
                  }
                  return {
                    lcsc_id: localPart.lcsc_id,
                    mpn: localPart.model || ref.display_name,
                    brand: localPart.brand,
                    series_id: ref.series_id,
                    catalog_code: localPart.catalog_code || ref.catalog_code,
                    catalog_name: localPart.catalog_name || ref.catalog_name,
                    package: localPart.package,
                    library_type: localPart.library_type,
                    stock: localPart.stock,
                    ...(localPart.unit_price !== null ? { unit_price: localPart.unit_price } : {}),
                    hydrated: false,
                    params: paramsObj,
                  };
                }
                return {
                  lcsc_id: ref.rep_lcsc_id,
                  mpn: ref.display_name,
                  series_id: ref.series_id,
                  catalog_code: ref.catalog_code,
                  catalog_name: ref.catalog_name,
                  hydrated: false,
                };
              });
              const combined = [...hydratedHead, ...lightweightTail];
              sendJson(200, {
                ok: true,
                source: 'vector_seed_live_hydration',
                total_matched: combined.length,
                hydrated_count: hydratedHead.filter((x) => x.hydrated).length,
                unknown_counts: {},
                results: combined,
                note: `本地离线 SQL 未命中：已通过种子向量召回 ${combined.length} 个系列（前 ${MAX_LIVE_HYDRATE} 位已抓实时库存与价格并 Write-Through，后续仅返名称与 C 编号以节省延迟）。`,
              });
              return;
            }

            // 种子向量未命中（例如零 SQL 下精确查 4.99k 0402 / 100nF 50V X7R 等无源阻容值）：直查 pro.lceda.cn
            const liveDirect = await searchParts(bridge, {
              query: liveSeedQuery,
              package: typeof body.package === 'string' ? body.package : undefined,
              basic_only: body.basic_only === true,
              in_stock_only: body.in_stock_only === true,
              limit: Math.min(Math.max(queryLimit, 4), 10),
              inspect_eda_lib: false,
              include_radar: false,
            });
            if (liveDirect.results.length > 0) {
              const items = liveDirect.results.map((item, idx) => {
                if (idx < MAX_LIVE_HYDRATE) {
                  return {
                    lcsc_id: item.lcsc_id,
                    mpn: item.mpn,
                    brand: item.brand,
                    catalog_code: item.catalog_code ?? '',
                    catalog_name: item.catalog_name ?? '',
                    package: item.package,
                    library_type: item.library_type,
                    stock: item.stock ?? 0,
                    price: item.price,
                    hydrated: true,
                    ...(item.eda_device_uuid ? { eda_device_uuid: item.eda_device_uuid } : {}),
                    ...(item.summary ? { summary: item.summary } : {}),
                    params: item.params,
                  };
                }
                return {
                  lcsc_id: item.lcsc_id,
                  mpn: item.mpn,
                  catalog_code: item.catalog_code ?? '',
                  catalog_name: item.catalog_name ?? '',
                  package: item.package,
                  hydrated: false,
                };
              });
              sendJson(200, {
                ok: true,
                source: 'pro_lceda_live_fallback',
                total_matched: items.length,
                hydrated_count: Math.min(items.length, MAX_LIVE_HYDRATE),
                unknown_counts: {},
                results: items,
                note: `本地离线 SQL 未命中：已实时直查官方商城（前 ${MAX_LIVE_HYDRATE} 位附完整实时参数与库存价格，后续精简为名称与 C 编号）。`,
              });
              return;
            }
          } catch {
            // 实时兜底异常时返回常规空结果
          }
        }

        let related_radar;
        const anchorId =
          typeof body.anchor_lcsc_id === 'string' && body.anchor_lcsc_id.trim()
            ? body.anchor_lcsc_id.trim()
            : results[0]?.lcsc_id;
        if (body.include_radar !== false && anchorId) {
          const anchorPart = catalog.getPart(anchorId);
          if (anchorPart) {
            const radarLimitVal = typeof body.radar_limit === 'number' ? body.radar_limit : 6;
            let semanticSeriesHits:
              | Array<{ series_id: string; score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>
              | undefined;
            try {
              const seedQuery = [
                anchorPart.catalog_name,
                anchorPart.model,
                anchorPart.description,
                anchorPart.feature_bullets.slice(0, 3).join(' '),
              ]
                .filter(Boolean)
                .join(' ')
                .slice(0, 240);
              semanticSeriesHits = await memory.recallRadarSemanticSeries({
                catalogCode: anchorPart.catalog_code,
                catalogName: anchorPart.catalog_name,
                anchorSeriesId: anchorPart.series_id,
                anchorLcscId: anchorPart.lcsc_id,
                anchorMpn: anchorPart.model,
                seedQuery,
                limit: Math.max(12, radarLimitVal * 2),
              });
            } catch {
              // fallback to structural + FTS radar
            }
            related_radar = catalog.getRelatedRadar(anchorPart, {
              limit: radarLimitVal,
              ...(semanticSeriesHits && semanticSeriesHits.length > 0 ? { semanticSeriesHits } : {}),
            });
          }
        }

        sendJson(200, {
          ok: true,
          total_matched: Math.max(qRes.total_matched, results.length),
          unknown_counts: qRes.unknown_counts,
          results,
          ...(related_radar && related_radar.length > 0 ? { related_radar } : {}),
          stats: catalog.getStats(),
        });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/radar' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const lcscId = typeof body.lcsc_id === 'string' ? body.lcsc_id.trim() : '';
        const catalog = getLcscCatalogStore();
        const anchor = lcscId ? catalog.getPart(lcscId) : null;
        if (!anchor) {
          // 无本地 SQL 参数库时：现场拉取该料并走纯向量系列召回 + 实时现货雷达
          if (lcscId) {
            const live = await searchParts(bridge, {
              lcsc_ids: [lcscId],
              inspect_eda_lib: false,
              include_radar: true,
              radar_limit: typeof body.limit === 'number' ? body.limit : 6,
            });
            const first = live.results[0];
            sendJson(200, {
              ok: true,
              found: Boolean(first),
              source: 'vector_seed_live_hydration',
              ...(first
                ? {
                    anchor: {
                      lcsc_id: first.lcsc_id,
                      mpn: first.mpn,
                      catalog_code: first.catalog_code ?? '',
                      catalog_name: first.catalog_name ?? '',
                      package: first.package,
                    },
                  }
                : {}),
              related_radar: live.related_radar ?? [],
            });
            return;
          }
          sendJson(200, { ok: true, found: false, related_radar: [] });
          return;
        }
        // 库 2 全品类预存向量召回（按 catalog_code 强分区隔离，优先 0 模型 vec-to-vec <1ms，兼容 Lite/Standard/Pro）
        const radarLimitVal = typeof body.limit === 'number' ? body.limit : 6;
        let semanticSeriesHits:
          | Array<{ series_id: string; score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>
          | undefined;
        try {
          const seedQuery = [
            anchor.catalog_name,
            anchor.model,
            anchor.description,
            anchor.feature_bullets.slice(0, 3).join(' '),
          ]
            .filter(Boolean)
            .join(' ')
            .slice(0, 260);
          semanticSeriesHits = await getPartsMemoryService().recallRadarSemanticSeries({
            catalogCode: anchor.catalog_code,
            catalogName: anchor.catalog_name,
            anchorSeriesId: anchor.series_id,
            anchorLcscId: anchor.lcsc_id,
            anchorMpn: anchor.model,
            seedQuery,
            limit: Math.max(12, radarLimitVal * 2),
          });
        } catch {
          // 向量/重排异常不影响结构化雷达主路径
        }
        const radar = catalog.getRelatedRadar(anchor, {
          limit: radarLimitVal,
          ...(semanticSeriesHits && semanticSeriesHits.length > 0 ? { semanticSeriesHits } : {}),
        });
        const sameSeriesMembers = anchor.series_id
          ? catalog.getSeriesMembers(anchor.series_id, anchor.lcsc_id, 24).map((m) => {
              const keySpecs = m.attrs
                .filter((a) =>
                  ['vout', 'iout', 'vin', 'resistance', 'capacitance', 'inductance', 'voltage_rating', 'tolerance', 'temp_coeff', 'frequency'].includes(
                    a.canonicalKey,
                  ),
                )
                .slice(0, 4)
                .map((a) => `${a.paramName}: ${a.valueText}`);
              return {
                lcsc_id: m.lcsc_id,
                mpn: m.model,
                brand: m.brand,
                package: m.package,
                library_type: m.library_type,
                stock: m.stock,
                ...(m.unit_price !== null ? { unit_price: m.unit_price } : {}),
                key_specs: keySpecs,
              };
            })
          : [];
        sendJson(200, {
          ok: true,
          found: true,
          anchor: {
            lcsc_id: anchor.lcsc_id,
            mpn: anchor.model,
            series_id: anchor.series_id,
            catalog_code: anchor.catalog_code,
            catalog_name: anchor.catalog_name,
            package: anchor.package,
          },
          same_series_members: sameSeriesMembers,
          related_radar: radar,
        });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/parts/datasheet-facts' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const memStore = getPartsMemoryService().getStore();
        const action = typeof body.action === 'string' ? body.action : 'record';
        const lcscId = typeof body.lcsc_id === 'string' ? body.lcsc_id.trim() : '';
        if (!lcscId) {
          sendJson(400, { ok: false, error: '缺少 lcsc_id' });
          return;
        }
        if (action === 'list') {
          sendJson(200, { ok: true, lcsc_id: lcscId, facts: memStore.listDatasheetFacts(lcscId) });
          return;
        }
        const paramName = typeof body.param_name === 'string' ? body.param_name.trim() : '';
        const valueText = typeof body.value_text === 'string' ? body.value_text.trim() : '';
        const pageRef = typeof body.page_ref === 'string' ? body.page_ref.trim() : '';
        const quote = typeof body.quote === 'string' ? body.quote.trim() : '';
        if (!paramName || !valueText || !pageRef) {
          sendJson(400, { ok: false, error: '缺少必填字段: param_name / value_text / page_ref' });
          return;
        }
        const canonicalKey =
          typeof body.canonical_key === 'string' && body.canonical_key.trim()
            ? body.canonical_key.trim()
            : resolveCanonicalKey(paramName, paramName);
        const qty = parseQuantity(valueText, canonicalKey);
        const saved = memStore.recordDatasheetFact({
          lcsc_id: lcscId,
          canonical_key: canonicalKey,
          param_name: paramName,
          value_text: valueText,
          value_min: qty ? qty.min : null,
          value_max: qty ? qty.max : null,
          canonical_unit: qty ? qty.canonicalUnit : '',
          cond_text: typeof body.cond_text === 'string' ? body.cond_text : '',
          caveat: typeof body.caveat === 'string' ? body.caveat : '',
          page_ref: pageRef,
          quote,
        });
        sendJson(200, { ok: true, ...saved });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/knowledge/')) {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = req.method === 'POST' || req.method === 'PATCH' ? await readJsonBody() : {};
        const buildModuleDocText = (m: {
          title: string;
          domain: string;
          summary: string;
          key_tradeoffs: string;
          input_rails: string[];
          output_rails: string[];
          interfaces: string[];
          core_lcsc_ids: string[];
        }): string =>
          [
            m.title,
            m.domain,
            m.summary,
            m.key_tradeoffs,
            m.input_rails.join(' '),
            m.output_rails.join(' '),
            m.interfaces.join(' '),
            m.core_lcsc_ids.join(' '),
          ]
            .filter(Boolean)
            .join(' | ');

        const buildLessonDocText = (l: {
          lesson_id: string;
          kind: string;
          title: string;
          tags: string[];
          scenario: string;
          pitfall: string;
          remedy: string;
          body: string;
          mpn_patterns: string[];
          net_patterns: string[];
        }): string =>
          [
            l.title,
            l.kind,
            l.tags.join(' '),
            l.scenario,
            l.kind === 'guideline' ? l.body.slice(0, 1200) : `${l.pitfall} ${l.remedy}`,
            l.mpn_patterns.join(' '),
            l.net_patterns.join(' '),
          ]
            .filter(Boolean)
            .join(' | ');

        if (urlPath === '/api/knowledge/modules' && req.method === 'GET') {
          const store = getSubcircuitStore();
          const domainParam = reqUrl.searchParams.get('domain')?.trim() || '';
          const minTrustParam = reqUrl.searchParams.get('min_trust')?.trim() || '';
          const queryParam = reqUrl.searchParams.get('query')?.trim() || '';
          const limit = Math.max(1, Math.min(200, Number(reqUrl.searchParams.get('limit') ?? 100) || 100));
          const domain = domainParam ? (domainParam as ModuleDomain) : undefined;
          const minTrust = minTrustParam ? (minTrustParam as ModuleTrustLevel) : undefined;
          const items = queryParam
            ? store.searchModules({ query: queryParam, domain, min_trust: minTrust, limit }).map((h) => h.module)
            : store.listModules({ domain, min_trust: minTrust, limit });
          sendJson(200, { ok: true, total: items.length, modules: items });
          return;
        }
        if (urlPath === '/api/knowledge/modules/seed' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const res = store.seedDefaultModules();
          sendJson(200, { ok: true, ...res, total: store.listModules({ limit: 200 }).length });
          return;
        }
        if (
          urlPath.startsWith('/api/knowledge/modules/') &&
          !['/api/knowledge/modules/search', '/api/knowledge/modules/instantiate', '/api/knowledge/modules/ingest', '/api/knowledge/modules/seed'].includes(urlPath)
        ) {
          const moduleId = decodeURIComponent(urlPath.slice('/api/knowledge/modules/'.length)).trim();
          const store = getSubcircuitStore();
          if (req.method === 'GET') {
            const mod = store.getModule(moduleId);
            if (!mod) {
              sendJson(404, { ok: false, error: `未找到子电路模块: ${moduleId}` });
              return;
            }
            sendJson(200, { ok: true, module: mod });
            return;
          }
          if (req.method === 'PATCH') {
            const updated = store.patchModule(moduleId, {
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.domain === 'string' ? { domain: body.domain as ModuleDomain } : {}),
              ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
              ...(typeof body.key_tradeoffs === 'string' ? { key_tradeoffs: body.key_tradeoffs } : {}),
              ...(typeof body.trust_level === 'string' ? { trust_level: body.trust_level as ModuleTrustLevel } : {}),
              ...(Array.isArray(body.input_rails) ? { input_rails: body.input_rails.map(String) } : {}),
              ...(Array.isArray(body.output_rails) ? { output_rails: body.output_rails.map(String) } : {}),
              ...(Array.isArray(body.interfaces) ? { interfaces: body.interfaces.map(String) } : {}),
            });
            if (!updated) {
              sendJson(404, { ok: false, error: `未找到子电路模块: ${moduleId}` });
              return;
            }
            getPartsMemoryService().embedEntityInBackground({
              entityType: 'module',
              entityId: updated.module_id,
              partitionKey: updated.domain,
              contentHash: updated.content_hash,
              docText: buildModuleDocText(updated),
            });
            sendJson(200, { ok: true, module: updated });
            return;
          }
          if (req.method === 'DELETE') {
            const deleted = store.deleteModule(moduleId);
            if (deleted) {
              try {
                getPartsMemoryService().getStore().deleteEntityEmbedding('module', moduleId);
              } catch {
                // ignore
              }
            }
            sendJson(deleted ? 200 : 404, {
              ok: deleted,
              ...(deleted ? { deleted: moduleId } : { error: `未找到子电路模块: ${moduleId}` }),
            });
            return;
          }
        }
        if (urlPath === '/api/knowledge/modules/search' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const domain = typeof body.domain === 'string' ? (body.domain as ModuleDomain) : undefined;
          const minTrust = typeof body.min_trust === 'string' ? (body.min_trust as ModuleTrustLevel) : undefined;
          const limit = typeof body.limit === 'number' ? body.limit : 5;
          const ftsHits = store.searchModules({ query, domain, min_trust: minTrust, limit: Math.max(limit * 3, 15) });
          if (!query) {
            sendJson(200, { ok: true, results: ftsHits.slice(0, limit) });
            return;
          }
          const corpus = store.listModules({ domain, min_trust: minTrust, limit: 150 });
          const hybrid = await getPartsMemoryService().hybridRankEntities({
            entityType: 'module',
            query,
            corpus: corpus.map((m) => ({
              id: m.module_id,
              partitionKey: m.domain,
              contentHash: m.content_hash,
              docText: buildModuleDocText(m),
              item: m,
            })),
            ftsHits: ftsHits.map((h) => ({ id: h.module.module_id, score: h.score })),
            limit,
          });
          sendJson(200, {
            ok: true,
            results: hybrid.results.map((r) => ({
              module: r.item,
              score: r.score,
              match_sources: r.sources,
              ...(r.rerank_score !== undefined ? { rerank_score: r.rerank_score } : {}),
            })),
            reranked: hybrid.reranked,
            ...(hybrid.degraded_reason ? { degraded_reason: hybrid.degraded_reason } : {}),
          });
          return;
        }
        if (urlPath === '/api/knowledge/modules/instantiate' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const moduleId = typeof body.module_id === 'string' ? body.module_id.trim() : '';
          if (!moduleId) {
            sendJson(400, { ok: false, error: '缺少 module_id' });
            return;
          }
          const result = await store.instantiateModule(moduleId, {
            ref_block_start: typeof body.ref_block_start === 'number' ? body.ref_block_start : undefined,
            existing_refs: Array.isArray(body.existing_refs) ? body.existing_refs.map(String) : undefined,
            verifyLiveParts: async (lcscIds) => {
              const map = new Map<string, { stock: number | null; library_type?: string; eda_device_uuid?: string }>();
              if (lcscIds.length === 0) return map;
              const live = await searchParts(bridge, {
                lcsc_ids: lcscIds,
                inspect_eda_lib: true,
                include_radar: false,
              });
              for (const r of live.results) {
                map.set(r.lcsc_id, {
                  stock: r.stock,
                  library_type: r.library_type,
                  eda_device_uuid: r.eda_device_uuid,
                });
              }
              return map;
            },
          });
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/knowledge/modules/ingest' && req.method === 'POST') {
          const store = getSubcircuitStore();
          if (typeof body.title !== 'string' || !body.blueprint || typeof body.blueprint !== 'object') {
            sendJson(400, { ok: false, error: '缺少 title 或 blueprint' });
            return;
          }
          const saved = store.upsertModule({
            module_id: typeof body.module_id === 'string' ? body.module_id : undefined,
            title: body.title,
            domain: (typeof body.domain === 'string' ? body.domain : 'other') as ModuleDomain,
            summary: typeof body.summary === 'string' ? body.summary : body.title,
            key_tradeoffs: typeof body.key_tradeoffs === 'string' ? body.key_tradeoffs : '',
            input_rails: Array.isArray(body.input_rails) ? body.input_rails.map(String) : [],
            output_rails: Array.isArray(body.output_rails) ? body.output_rails.map(String) : [],
            interfaces: Array.isArray(body.interfaces) ? body.interfaces.map(String) : [],
            blueprint: body.blueprint as Parameters<typeof store.upsertModule>[0]['blueprint'],
            layout_hints: Array.isArray(body.layout_hints)
              ? (body.layout_hints as Parameters<typeof store.upsertModule>[0]['layout_hints'])
              : [],
            trust_level: (typeof body.trust_level === 'string' ? body.trust_level : 'candidate') as ModuleTrustLevel,
            source_type: (typeof body.source_type === 'string' ? body.source_type : 'local') as Parameters<
              typeof store.upsertModule
            >[0]['source_type'],
            source_url: typeof body.source_url === 'string' ? body.source_url : '',
            source_author: typeof body.source_author === 'string' ? body.source_author : '',
            source_license: typeof body.source_license === 'string' ? body.source_license : '',
          });
          getPartsMemoryService().embedEntityInBackground({
            entityType: 'module',
            entityId: saved.module.module_id,
            partitionKey: saved.module.domain,
            contentHash: saved.module.content_hash,
            docText: buildModuleDocText(saved.module),
          });
          sendJson(200, { ok: true, ...saved });
          return;
        }
        if (urlPath === '/api/knowledge/lessons' && req.method === 'GET') {
          const store = getLessonSkillStore();
          const includeStale = reqUrl.searchParams.get('include_stale') === '1';
          const kindParam = reqUrl.searchParams.get('kind')?.trim() || '';
          const stageParam = reqUrl.searchParams.get('stage')?.trim() || '';
          const queryParam = reqUrl.searchParams.get('query')?.trim() || '';
          const kind = kindParam === 'guideline' || kindParam === 'pitfall' ? (kindParam as LessonKind) : undefined;
          const stage = ['orchestrator', 'selection', 'script', 'validate', 'audit', 'pcb'].includes(stageParam)
            ? (stageParam as LessonStage)
            : undefined;
          let items = queryParam
            ? store.searchLessons(queryParam, { limit: 100, stage, kind }).map((h) => h.lesson)
            : store.listLessons(includeStale).filter((l) => {
                if (kind && l.kind !== kind) return false;
                if (stage && !l.stages.includes(stage)) return false;
                return true;
              });
          if (!includeStale && queryParam) {
            items = items.filter((l) => !l.stale);
          }
          sendJson(200, { ok: true, total: items.length, lessons: items });
          return;
        }
        if (
          urlPath.startsWith('/api/knowledge/lessons/') &&
          !['/api/knowledge/lessons/record', '/api/knowledge/lessons/search'].includes(urlPath)
        ) {
          const lessonId = decodeURIComponent(urlPath.slice('/api/knowledge/lessons/'.length)).trim();
          const store = getLessonSkillStore();
          if (req.method === 'GET') {
            const lesson = store.getLesson(lessonId);
            if (!lesson) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return;
            }
            sendJson(200, { ok: true, lesson });
            return;
          }
          if (req.method === 'PATCH') {
            const updated = store.patchLesson(lessonId, {
              ...(body.kind === 'guideline' || body.kind === 'pitfall' ? { kind: body.kind as LessonKind } : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(Array.isArray(body.stages) ? { stages: body.stages as LessonStage[] } : {}),
              ...(body.severity === 'blocker' || body.severity === 'caution'
                ? { severity: body.severity as LessonSeverity }
                : {}),
              ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
              ...(typeof body.stale === 'boolean' ? { stale: body.stale } : {}),
              ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
              ...(Array.isArray(body.lcsc_ids) ? { lcsc_ids: body.lcsc_ids.map(String) } : {}),
              ...(Array.isArray(body.mpn_patterns) ? { mpn_patterns: body.mpn_patterns.map(String) } : {}),
              ...(Array.isArray(body.catalog_codes) ? { catalog_codes: body.catalog_codes.map(String) } : {}),
              ...(Array.isArray(body.net_patterns) ? { net_patterns: body.net_patterns.map(String) } : {}),
              ...(typeof body.scenario === 'string' ? { scenario: body.scenario } : {}),
              ...(typeof body.pitfall === 'string' ? { pitfall: body.pitfall } : {}),
              ...(typeof body.remedy === 'string' ? { remedy: body.remedy } : {}),
              ...(typeof body.body === 'string' ? { body: body.body } : {}),
              ...(body.trust_level === 'candidate' ||
              body.trust_level === 'verified' ||
              body.trust_level === 'board_proven'
                ? { trust_level: body.trust_level as LessonTrustLevel }
                : {}),
            });
            if (!updated) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return;
            }
            getPartsMemoryService().embedEntityInBackground({
              entityType: 'lesson',
              entityId: updated.lesson_id,
              partitionKey: '',
              contentHash: updated.content_hash,
              docText: buildLessonDocText(updated),
            });
            sendJson(200, { ok: true, lesson: updated });
            return;
          }
          if (req.method === 'DELETE') {
            const deleted = store.deleteLesson(lessonId);
            if (deleted) {
              try {
                getPartsMemoryService().getStore().deleteEntityEmbedding('lesson', lessonId);
              } catch {
                // ignore
              }
            }
            sendJson(deleted ? 200 : 404, {
              ok: deleted,
              ...(deleted ? { deleted: lessonId } : { error: `未找到经验/规范卡片: ${lessonId}` }),
            });
            return;
          }
        }
        if (urlPath === '/api/knowledge/lessons/record' && req.method === 'POST') {
          const store = getLessonSkillStore();
          const kind: LessonKind = body.kind === 'guideline' ? 'guideline' : 'pitfall';
          if (typeof body.title !== 'string' || !body.title.trim()) {
            sendJson(400, { ok: false, error: '缺少必填字段: title' });
            return;
          }
          if (kind === 'guideline') {
            const hasContent =
              (typeof body.body === 'string' && body.body.trim().length > 0) ||
              (typeof body.remedy === 'string' && body.remedy.trim().length > 0);
            if (!hasContent) {
              sendJson(400, { ok: false, error: 'guideline 卡片缺少必填字段: body（规范正文）' });
              return;
            }
          } else if (typeof body.pitfall !== 'string' || typeof body.remedy !== 'string') {
            sendJson(400, { ok: false, error: 'pitfall 卡片缺少必填字段: pitfall / remedy' });
            return;
          }
          const saved = store.recordLesson({
            lesson_id: typeof body.lesson_id === 'string' ? body.lesson_id : undefined,
            kind,
            title: body.title,
            stages: Array.isArray(body.stages) ? (body.stages as LessonStage[]) : undefined,
            severity: (body.severity === 'blocker' ? 'blocker' : 'caution') as LessonSeverity,
            pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
            lcsc_ids: Array.isArray(body.lcsc_ids) ? body.lcsc_ids.map(String) : [],
            mpn_patterns: Array.isArray(body.mpn_patterns) ? body.mpn_patterns.map(String) : [],
            catalog_codes: Array.isArray(body.catalog_codes) ? body.catalog_codes.map(String) : [],
            net_patterns: Array.isArray(body.net_patterns) ? body.net_patterns.map(String) : [],
            scenario: typeof body.scenario === 'string' ? body.scenario : body.title,
            pitfall: typeof body.pitfall === 'string' ? body.pitfall : '',
            remedy: typeof body.remedy === 'string' ? body.remedy : '',
            body: typeof body.body === 'string' ? body.body : '',
            trust_level: (typeof body.trust_level === 'string'
              ? body.trust_level
              : kind === 'guideline'
                ? 'verified'
                : 'candidate') as LessonTrustLevel,
          });
          getPartsMemoryService().embedEntityInBackground({
            entityType: 'lesson',
            entityId: saved.lesson_id,
            partitionKey: '',
            contentHash: saved.content_hash,
            docText: buildLessonDocText(saved),
          });
          sendJson(200, { ok: true, lesson: saved });
          return;
        }
        if (urlPath === '/api/knowledge/lessons/search' && req.method === 'POST') {
          const store = getLessonSkillStore();
          const lessonId = typeof body.lesson_id === 'string' ? body.lesson_id.trim() : '';
          if (lessonId) {
            const found = store.getLesson(lessonId);
            if (!found) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return;
            }
            store.recordFeedback(found.lesson_id, 'adopted');
            sendJson(200, { ok: true, total: 1, lessons: [{ ...found, score: 1 }] });
            return;
          }
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const stage =
            typeof body.stage === 'string' &&
            ['orchestrator', 'selection', 'script', 'validate', 'audit', 'pcb'].includes(body.stage)
              ? (body.stage as LessonStage)
              : undefined;
          const kind =
            body.kind === 'guideline' || body.kind === 'pitfall' ? (body.kind as LessonKind) : undefined;
          const limit =
            typeof body.limit === 'number' && Number.isFinite(body.limit)
              ? Math.max(1, Math.min(15, Math.floor(body.limit)))
              : 5;
          const includeBody = body.include_body !== false;

          const ftsHits = store.searchLessons(query, { limit: Math.max(limit * 3, 15), stage, kind });
          let finalHits: Array<{
            lesson: ReturnType<typeof store.listLessons>[number];
            score: number;
            match_sources?: string[];
            rerank_score?: number;
          }> = ftsHits.slice(0, limit);
          let reranked = false;
          let degradedReason: string[] | undefined;

          if (query) {
            const exact = store.getLesson(query);
            if (exact && !exact.stale && (!stage || exact.stages.includes(stage)) && (!kind || exact.kind === kind)) {
              finalHits = [{ lesson: exact, score: 1, match_sources: ['exact_id'] }];
            } else {
              const filteredCorpus = store.listLessons(false).filter((l) => {
                if (stage && !l.stages.includes(stage)) return false;
                if (kind && l.kind !== kind) return false;
                return true;
              });
              const hybrid = await getPartsMemoryService().hybridRankEntities({
                entityType: 'lesson',
                query,
                corpus: filteredCorpus.map((l) => ({
                  id: l.lesson_id,
                  partitionKey: '',
                  contentHash: l.content_hash,
                  docText: buildLessonDocText(l),
                  item: l,
                })),
                ftsHits: ftsHits.map((h) => ({ id: h.lesson.lesson_id, score: h.score })),
                limit,
              });
              reranked = hybrid.reranked;
              degradedReason = hybrid.degraded_reason;
              finalHits = hybrid.results.map((r) => ({
                lesson: r.item,
                score: r.score,
                match_sources: r.sources,
                ...(r.rerank_score !== undefined ? { rerank_score: r.rerank_score } : {}),
              }));
            }
          }

          for (const h of finalHits) {
            store.recordFeedback(h.lesson.lesson_id, 'adopted');
          }
          sendJson(200, {
            ok: true,
            total: finalHits.length,
            reranked,
            ...(degradedReason ? { degraded_reason: degradedReason } : {}),
            lessons: finalHits.map((h) => ({
              lesson_id: h.lesson.lesson_id,
              kind: h.lesson.kind,
              title: h.lesson.title,
              stages: h.lesson.stages,
              severity: h.lesson.severity,
              pinned: h.lesson.pinned,
              tags: h.lesson.tags,
              trust_level: h.lesson.trust_level,
              scenario: h.lesson.scenario,
              ...(h.lesson.kind === 'guideline'
                ? includeBody
                  ? { body: h.lesson.body }
                  : { body_preview: h.lesson.body.slice(0, 240) }
                : { pitfall: h.lesson.pitfall, remedy: h.lesson.remedy }),
              score: h.score,
              ...(h.match_sources ? { match_sources: h.match_sources } : {}),
              ...(h.rerank_score !== undefined ? { rerank_score: h.rerank_score } : {}),
            })),
          });
          return;
        }
        if (urlPath === '/api/knowledge/dispatch-recall' && req.method === 'POST') {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const stage =
            typeof body.stage === 'string' &&
            ['orchestrator', 'selection', 'script', 'validate', 'audit', 'pcb'].includes(body.stage)
              ? (body.stage as LessonStage)
              : undefined;
          // Reranker 生效时默认 0.55 高置信防噪音闸；Reranker 禁用/降级时兜底 0.45
          const rerankMin = typeof body.min_score === 'number' ? body.min_score : 0.55;
          const fallbackMin = typeof body.fallback_min_score === 'number' ? body.fallback_min_score : 0.45;
          if (!query) {
            sendJson(200, { ok: true, modules: [], lessons: [] });
            return;
          }
          const memService = getPartsMemoryService();
          const lessonStore = getLessonSkillStore();
          const shouldRecallModules = !stage || stage === 'selection';

          let partHits: Array<{
            lcsc_id: string;
            mpn: string;
            brand: string;
            pkg: string;
            library_type: string;
            trust_level: string;
            summary: string;
            notes: string;
            score: number;
            sources: string[];
          }> = [];
          if (shouldRecallModules) {
            try {
              const pRecall = await memService.recallVerifiedPartsForDispatch(query, {
                limit: 3,
                rerankThreshold: rerankMin,
                fallbackMinScore: fallbackMin,
              });
              partHits = pRecall.results;
            } catch {
              // 库 1 私有记忆召回失败不影响派发
            }
          }

          let modHits: Array<{
            module: ReturnType<ReturnType<typeof getSubcircuitStore>['listModules']>[number];
            score: number;
            sources?: string[];
          }> = [];
          if (shouldRecallModules) {
            const subStore = getSubcircuitStore();
            const modCorpus = subStore.listModules({ limit: 150 });
            if (modCorpus.length > 0) {
              const modFts = subStore.searchModules({ query, limit: 12 });
              const modHybrid = await memService.hybridRankEntities({
                entityType: 'module',
                query,
                corpus: modCorpus.map((m) => ({
                  id: m.module_id,
                  partitionKey: m.domain,
                  contentHash: m.content_hash,
                  docText: buildModuleDocText(m),
                  item: m,
                })),
                ftsHits: modFts.map((h) => ({ id: h.module.module_id, score: h.score })),
                limit: 2,
                rerankThreshold: rerankMin,
                fallbackMinScore: fallbackMin,
              });
              modHits = modHybrid.results.map((r) => ({ module: r.item, score: r.score, sources: r.sources }));
            }
          }

          const lessonCorpus = lessonStore
            .listLessons(false)
            .filter((l) => !stage || l.stages.includes(stage));
          const lessonFts = lessonStore.searchLessons(query, { limit: 12, stage });
          const lessonHybrid = await memService.hybridRankEntities({
            entityType: 'lesson',
            query,
            corpus: lessonCorpus.map((l) => ({
              id: l.lesson_id,
              partitionKey: '',
              contentHash: l.content_hash,
              docText: buildLessonDocText(l),
              item: l,
            })),
            ftsHits: lessonFts.map((h) => ({ id: h.lesson.lesson_id, score: h.score })),
            limit: 4,
            rerankThreshold: rerankMin,
            fallbackMinScore: fallbackMin,
          });
          const lessonHits = lessonHybrid.results.map((r) => ({
            lesson: r.item,
            score: r.score,
            sources: r.sources,
          }));
          for (const lh of lessonHits) {
            lessonStore.recordFeedback(lh.lesson.lesson_id, 'injected');
          }
          sendJson(200, {
            ok: true,
            reranked: lessonHybrid.reranked,
            ...(lessonHybrid.degraded_reason ? { degraded_reason: lessonHybrid.degraded_reason } : {}),
            parts: partHits,
            modules: modHits.map((h) => ({
              module_id: h.module.module_id,
              title: h.module.title,
              domain: h.module.domain,
              trust_level: h.module.trust_level,
              summary: h.module.summary,
              key_tradeoffs: h.module.key_tradeoffs,
              score: h.score,
              ...(h.sources ? { match_sources: h.sources } : {}),
            })),
            lessons: lessonHits.map((h) => ({
              lesson_id: h.lesson.lesson_id,
              kind: h.lesson.kind,
              title: h.lesson.title,
              severity: h.lesson.severity,
              scenario: h.lesson.scenario,
              pitfall: h.lesson.pitfall,
              remedy: h.lesson.remedy,
              body: h.lesson.body,
              score: h.score,
              ...(h.sources ? { match_sources: h.sources } : {}),
            })),
          });
          return;
        }
        sendJson(404, { ok: false, error: `Unknown knowledge endpoint: ${urlPath}` });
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
          const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : '';
          const validScopes = new Set(['all', 'private', 'pinned', 'verified', 'candidate', 'blacklisted']);
          const result = await memory.searchPartsMemory({
            query: typeof body.query === 'string' ? body.query : undefined,
            scope: validScopes.has(rawScope) ? (rawScope as never) : undefined,
            catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
            package: typeof body.package === 'string' ? body.package : undefined,
            basic_only: body.basic_only === true,
            verified_only: body.verified_only === true,
            include_blacklisted: body.include_blacklisted === true,
            dedupe_series: body.dedupe_series === true,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
          });
          if (result.ok && result.results.length > 0) {
            try {
              const lessons = getLessonSkillStore();
              const warnings = lessons.matchParts(
                result.results.map((r) => ({
                  lcsc_id: r.lcsc_id,
                  mpn: r.mpn,
                  catalog_code: r.catalog_code ?? '',
                })),
              );
              const warnById = new Map<string, string[]>();
              for (const w of warnings) {
                const arr = warnById.get(w.lcsc_id) ?? [];
                arr.push(`[${w.severity}] ${w.title}: ${w.summary}`);
                warnById.set(w.lcsc_id, arr);
              }
              for (const item of result.results) {
                const wl = warnById.get(item.lcsc_id);
                if (wl?.length) item.pitfall_warning = wl.join(' | ');
              }
            } catch {
              // non-fatal pitfall annotation
            }
          }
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
        if (partMatch && req.method === 'GET') {
          const found = memory.getPart(decodeURIComponent(partMatch[1]), true);
          if (!found) {
            sendJson(404, { ok: false, error: '未找到该物料或 lcsc_id 非法' });
            return;
          }
          sendJson(200, { ok: true, part: found });
          return;
        }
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

        if (urlPath === '/api/memory/unified-reindex' && req.method === 'POST') {
          const body = await readJsonBody();
          const job = memory.startUnifiedReindex({
            force: body.force === true,
            rebuildSeries: body.rebuildSeries === true,
            batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
          });
          sendJson(200, { ok: job.status !== 'error', job });
          return;
        }

        if (urlPath === '/api/memory/unified-reindex/status' && req.method === 'GET') {
          sendJson(200, { ok: true, job: memory.getUnifiedReindexStatus() });
          return;
        }

        if (urlPath === '/api/memory/reindex' && req.method === 'POST') {
          sendJson(200, { ok: true, ...(await memory.reindexActiveSpace()) });
          return;
        }

        if (urlPath === '/api/memory/catalog-reindex' && req.method === 'POST') {
          const body = await readJsonBody();
          const status = memory.startCatalogSeriesReindex({
            rebuildSeries: body.rebuildSeries === true,
            force: body.force === true,
            batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
          });
          sendJson(200, { ok: status.status !== 'error', job: status });
          return;
        }

        if (urlPath === '/api/memory/catalog-reindex/status' && req.method === 'GET') {
          sendJson(200, { ok: true, job: memory.getCatalogReindexStatus() });
          return;
        }

        if (urlPath === '/api/memory/merge-package' && req.method === 'POST') {
          const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
          const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
          let tempPath: string | null = null;
          let targetDbPath = '';
          let filename = '';
          try {
            if (contentType.includes('application/octet-stream')) {
              const chunks: Buffer[] = [];
              for await (const chunk of req) {
                chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
              }
              const buf = Buffer.concat(chunks);
              if (buf.length < 16 || !buf.subarray(0, 16).equals(SQLITE_MAGIC)) {
                sendJson(400, { ok: false, error: '上传的文件不是有效的 SQLite 参数包 (.db)' });
                return;
              }
              const hdrName = req.headers['x-filename'];
              filename =
                typeof hdrName === 'string' && hdrName.trim()
                  ? decodeURIComponent(hdrName.trim())
                  : 'package.db';
              tempPath = path.join(os.tmpdir(), `eda-merge-pack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
              await fs.writeFile(tempPath, buf);
              targetDbPath = tempPath;
            } else {
              const body = await readJsonBody();
              if (typeof body.db_path === 'string' && body.db_path.trim()) {
                targetDbPath = path.resolve(body.db_path.trim());
                filename = path.basename(targetDbPath);
                try {
                  const fh = await fs.open(targetDbPath, 'r');
                  try {
                    const hdr = Buffer.alloc(16);
                    const { bytesRead } = await fh.read(hdr, 0, 16, 0);
                    if (bytesRead < 16 || !hdr.equals(SQLITE_MAGIC)) {
                      sendJson(400, { ok: false, error: '指定路径不是有效的 SQLite 参数包 (.db)' });
                      return;
                    }
                  } finally {
                    await fh.close();
                  }
                } catch {
                  sendJson(400, { ok: false, error: `找不到或无法读取参数包文件: ${targetDbPath}` });
                  return;
                }
              } else if (typeof body.data_base64 === 'string' && body.data_base64.trim()) {
                const buf = Buffer.from(body.data_base64.trim(), 'base64');
                if (buf.length < 16 || !buf.subarray(0, 16).equals(SQLITE_MAGIC)) {
                  sendJson(400, { ok: false, error: '上传的 Base64 数据不是有效的 SQLite 参数包 (.db)' });
                  return;
                }
                filename =
                  typeof body.filename === 'string' && body.filename.trim()
                    ? body.filename.trim()
                    : 'package.db';
                tempPath = path.join(os.tmpdir(), `eda-merge-pack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
                await fs.writeFile(tempPath, buf);
                targetDbPath = tempPath;
              } else {
                sendJson(400, {
                  ok: false,
                  error: '请提供 db_path、data_base64 或直接以 application/octet-stream 上传 .db 文件',
                });
                return;
              }
            }
            const report = memory.mergeKnowledgePackage(targetDbPath);
            sendJson(report.ok ? 200 : 400, {
              ...report,
              ...(filename ? { filename } : {}),
            });
          } finally {
            if (tempPath) {
              for (const suffix of ['', '-wal', '-shm']) {
                await fs.rm(`${tempPath}${suffix}`, { force: true }).catch(() => undefined);
              }
            }
          }
          return;
        }

        if (urlPath === '/api/memory/export-private' && req.method === 'POST') {
          const body = await readJsonBody();
          const format = body.format === 'binary' ? 'binary' : 'json';
          const explicitOut = typeof body.out_path === 'string' && body.out_path.trim() ? path.resolve(body.out_path.trim()) : '';
          const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const defaultFilename = `parts-private-backup-${stamp}.db`;
          const targetPath =
            explicitOut ||
            path.join(os.tmpdir(), `eda-private-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
          const filename = explicitOut ? path.basename(explicitOut) : defaultFilename;
          try {
            const exported = memory.exportPrivateAssets(targetPath);
            if (!exported.ok) {
              sendJson(500, { ok: false, error: exported.error ?? '导出私有资产失败' });
              return;
            }
            const buf = await fs.readFile(exported.path);
            if (format === 'binary') {
              res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${filename}"`,
                'Cache-Control': 'no-store',
                'Content-Length': String(buf.byteLength),
              });
              res.end(buf);
              return;
            }
            sendJson(200, {
              ok: true,
              path: explicitOut || filename,
              filename,
              bytes: exported.bytes,
              counts: exported.counts,
              data_base64: buf.toString('base64'),
            });
          } finally {
            if (!explicitOut) {
              for (const suffix of ['', '-wal', '-shm']) {
                await fs.rm(`${targetPath}${suffix}`, { force: true }).catch(() => undefined);
              }
            }
          }
          return;
        }

        if (urlPath === '/api/memory/restore-seed' && req.method === 'POST') {
          const result = memory.restoreSeedVectors();
          sendJson(result.ok ? 200 : 404, result);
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

        if (urlPath === '/api/memory/delete-space' && req.method === 'POST') {
          const body = await readJsonBody();
          const spaceId =
            typeof body.spaceId === 'string'
              ? body.spaceId
              : typeof body.space_id === 'string'
                ? body.space_id
                : '';
          const result = memory.deleteSpace(spaceId);
          sendJson(result.ok ? 200 : 400, { ...result, stats: memory.getStats() });
          return;
        }

        if (urlPath === '/api/memory/test-embedding' && req.method === 'POST') {
          const body = await readJsonBody().catch(() => ({}));
          sendJson(200, await memory.testEmbedding(body as never));
          return;
        }

        if (urlPath === '/api/memory/test-reranker' && req.method === 'POST') {
          const body = await readJsonBody().catch(() => ({}));
          sendJson(200, await memory.testReranker(body as never));
          return;
        }

        if (urlPath === '/api/memory/test-summarizer' && req.method === 'POST') {
          const body = await readJsonBody().catch(() => ({}));
          sendJson(200, await memory.testSummarizer(body as never));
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
