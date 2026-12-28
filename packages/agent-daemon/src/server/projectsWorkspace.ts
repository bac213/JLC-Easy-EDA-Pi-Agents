// Extracted from src/server.ts
import type { ServerContext, CachedProjectsPayload, EdaTeamCategory } from './types.js';
import { requestObject, requestString, optionalRequestString, optionalRequestBoolean, requestArray, requestIds, requestEprj3Dir } from './httpHelpers.js';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getProjectSemanticDiff, readProjectFileAtRef } from '../tools/eprj3GitService.js';
import { readEprj3Tree } from '../tools/eprj3SemanticService.js';
import { createCheckpoint, initProjectGit } from '../tools/eprj3WorkspaceService.js';
import { createWorktree, listWorktrees, mergeWorktree, removeWorktree, resolveWorktreeDir, scoreWorktree } from '../tools/worktreeService.js';

export function createProjectsWorkspaceHelpers(
  deps: Pick<ServerContext, 'piAgentDir' | 'options' | 'workspacesRoot'> & {
    getBridge: () => ServerContext['bridge'];
    getMigration: () => ServerContext['migration'];
  },
) {
  const { piAgentDir, options, workspacesRoot } = deps;

  let projectsCache: { data: CachedProjectsPayload; fetchedAt: number } | null = null;
  let projectsInFlight: Promise<CachedProjectsPayload> | null = null;
  const PROJECTS_CACHE_TTL_MS = 60_000;

  const fetchEdaProjects = async (force = false): Promise<CachedProjectsPayload> => {
    if (!deps.getBridge().getContext().connected) {
      await deps.getBridge().probeCliNow(true);
    }
    if (!deps.getBridge().getContext().connected) {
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
          const tree = (await deps.getBridge().callEda(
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
              const curDoc = await deps.getBridge().callEda(
                'dmt_SelectControl.getCurrentDocumentInfo',
                [],
                2500,
              );
              if (curDoc && typeof curDoc === 'object') {
                const cur = (await deps.getBridge().callEda(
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
            deps.getBridge().callEda('dmt_Workspace.getCurrentWorkspaceInfo', [], 5000),
            deps.getBridge().callEda('dmt_Project.getCurrentProjectInfo', [], 5000),
            deps.getBridge().callEda('dmt_Team.getAllTeamsInfo', [], 6000),
            deps.getBridge().callEda('dmt_Team.getAllInvolvedTeamInfo', [], 6000),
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
              const rawUuids = await deps.getBridge().callEda(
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
            const rawUuids = await deps.getBridge().callEda('dmt_Project.getAllProjectsUuid', [], 8000);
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
              const info = (await deps.getBridge().callEda(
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
          connected: deps.getBridge().getContext().connected,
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
    const ctxProjectName = deps.getBridge().getContext().projectName?.trim();
    if (ctxProjectName) {
      const byName = projects.find((p) => p.name === ctxProjectName);
      if (byName?.shadowPath && existsSync(byName.shadowPath)) return byName.shadowPath;
    }
    return null;
  };

  const openInClient = async (dir: string): Promise<string | undefined> => {
    try {
      await deps.getBridge().callCliCommand('open', { path: dir }, 20000);
      return undefined;
    } catch (error) {
      return `已写入磁盘，但客户端热同步失败：${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const workspaceRoutes = new Map<string, (body: Record<string, unknown>) => Promise<object>>([
    ['GET /api/eda/migration/state', () => deps.getMigration().getState()],
    ['POST /api/eda/migration/export-online', body => deps.getMigration().exportOnlineProjects(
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
    ['POST /api/eda/migration/stage-backups', body => deps.getMigration().stageBackups({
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
      return deps.getMigration().importStagedToEprj3({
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
      if (action === 'abort') return deps.getMigration().merge.abort(sessionId);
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
        return deps.getMigration().merge.apply(sessionId, {
          choices,
          message: optionalRequestString(body.message, 'message'),
          force: optionalRequestBoolean(body.force, 'force'),
        });
      }
      throw new TypeError('action 须为 apply 或 abort');
    }],
    ['DELETE /api/eda/migration/staging', body => deps.getMigration().clearStaging({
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
      if (kind === 'files') return deps.getMigration().merge.compare(sessionId);
      const relPath = requestString(query.get('relPath'), 'relPath');
      if (kind === 'diff') return deps.getMigration().merge.fileDiff(sessionId, relPath);
      if (kind === 'file') {
        const side = query.get('side');
        if (side !== 'local' && side !== 'incoming') throw new TypeError('side 须为 local 或 incoming');
        return deps.getMigration().merge.readFile(sessionId, relPath, side);
      }
      throw new TypeError('kind 须为 files / diff / file');
    }],
  ]);

  const getProjectsCache = () => projectsCache;
  const clearProjectsCache = () => { projectsCache = null; };

  return { fetchEdaProjects, resolveWorkspaceForProject, openInClient, workspaceRoutes, queryRoutes, getProjectsCache, clearProjectsCache };
}
