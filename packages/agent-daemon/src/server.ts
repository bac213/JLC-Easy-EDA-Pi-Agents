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
  type PcbBrief,
  type StateSnapshotMsg,
  type UiToDaemonMessage,
} from '@eda-pi/protocol';
import {
  applyPcbBoardOutline,
  assertWorkOrderMatchesLocked,
  capturePcbSceneReadOnly,
  createPcbLayout,
  executeWorkOrderWithGate,
  invalidateTicketsForBoard,
  listPcbGuiSessions,
  probePcbWithoutOutline,
  scenePartToPlacerPart,
  SnapCollisionError,
} from './pcb/layoutService.js';
import { estimateRecommendedBoardSizesMm, type BoardOutlineShape } from './pcb/boardGeometry.js';
import { editRefs } from './pcb/placementEdit.js';
import { piLayoutAgent } from './pcb/piLayoutAgent.js';
import { inspectPcbConstraintsFile, readPcbBrief, readPcbConstraints, readPcbConstraintsStrict, savePcbBrief, scanProjectForPcbHandoff } from './pcb/briefStore.js';
import {
  buildMacroFloorplanDraft,
  cacheLatestMacroDraft,
  computeTopologyMatrix,
  getCachedLatestMacroDraft,
  invalidateCachedMacroDraft,
  loadCompressedModuleDigests,
  loadSchematicLayoutHints,
  previewFloorplanPlacement,
  previewInterModuleTrunks,
  readOnlyPlacementsToMacroHints,
  readPcbFloorplan,
  savePcbFloorplan,
  saveSchematicLayoutHints,
} from './pcb/floorplanService.js';
import { runPcbFullAudit, type OfficialDrcInput } from './pcb/reviewAuditService.js';
import { createPcbPatchService } from './pcb/pcbPatchService.js';
import { createBlockFirstService } from './pcb/blockFirstService.js';
import { createPcbDfmService, type PcbDfmCheckOptions } from './pcb/pcbDfmService.js';
import { createPcbSimulateService, type PcbSimulateOptions } from './pcb/pcbSimulateService.js';
import { PcbToolLibraryStore } from './tools/toolLibraryStore.js';
import type { NativePcbOpInput } from './pcb/pcbApplyNativeOps.js';
import type { PcbPatch } from './pcb/pcbPatch.js';
import type { BlockMacroPackOptions } from './pcb/blockMacroPacker.js';
import type { CardinalSide, ModuleBlock } from './pcb/moduleBlock.js';
import { acquireRustWorkerLease, drainAndShutdownRustWorker, getRustCoreStatus } from './pcb/rustCoreBridge.js';
import {
  NEURAL_MODEL_IDS,
  acquireNeuralModelsLease,
  getNeuralModelStatus,
  reloadNeuralModelRegistryFromConfig,
  shutdownNeuralModels,
  testNeuralRuntime,
  type NeuralModelId,
} from './ml/modelRegistry.js';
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
import type {
  MicroJudgeDiffReport,
  MicroJudgeMode,
  MicroJudgeReport,
  MicroPlacementMetadata,
  MicroTierRequest,
} from './pcb/microLayoutPlacer.js';
import { EdaBridge } from './bridge/edaBridge.js';
import { createEdaEnvironment } from './bridge/edaEnvironment.js';
import { PiRuntimeManager } from './runtime/piRuntime.js';
import {
  AgentIdentityRegistry,
  CANONICAL_AGENT_ROLES,
  ROLE_PROFILES,
  readHeaderValue,
  type CanonicalAgentRole,
  type ResolvedRequestIdentity,
} from './runtime/agentIdentity.js';
import { TaskGateScheduler } from './scheduler/taskGateScheduler.js';
import {
  normalizeBoardPartitionKey,
  PcbGateScheduler,
  PcbGateSchedulerRegistry,
  resolveAndVerifyBoardRevisionInput,
  validateSceneMatchesIdentity,
  type PcbBoardIdentity,
} from './scheduler/pcbGateScheduler.js';
import {
  buildBriefModulesFromPcbBrief,
  buildPcbBaselineFromScene,
  coerceMacroWorkOrder,
  normalizeRef,
  runWorkOrderReconcileSuite,
  type ModuleWorkOrder,
  type WorkOrderReconcileSuiteInput,
} from './pcb/macroWorkOrder.js';
import {
  planPassiveArrayLayout,
  type PassiveArrayLayoutOptions,
  type PlacerNet,
  type PlacerPart,
} from './pcb/passiveArrayPlacer.js';
import {
  ELECTRICAL_TEMPLATE_SCHEMAS,
  ELECTRICAL_TIER1_TEMPLATES,
  runElectricalVerify,
  type ElectricalVerifyBatchRequest,
} from './tools/electricalVerify.js';
import {
  formatCompactRagContext,
  browseDistilledPack,
  getDistilledRagPackMeta,
  resetDistilledRagCache,
  searchDesignSchemes,
  searchDesignSchemesHybrid,
  searchPairedSubmodules,
  searchPairedSubmodulesHybrid,
  searchProjectSchemes,
  searchRecurringPitfalls,
  type DistilledDomain,
} from './tools/distilledRagPack.js';
import {
  buildEdaRpcHint,
  CanvasLockBusyError,
  CanvasLockCancelledError,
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
  readPhysicalPinGroups,
  editSchematicPrimitives,
  placeSchematicComponents,
  type ConnectSchematicInput,
  type EditSchematicInput,
  type PlaceSchematicInput,
} from './tools/edaSchematicWriteService.js';
import {
  commitSchBlockSandbox,
  sandboxSchBlock,
  type SchBlockCommitInput,
  type SchBlockSandboxInput,
} from './tools/schBlockSandbox.js';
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
  buildCustomDevice,
  inspectLibraryItem,
  readCustomLibraryManifestSync,
  searchLibraryFootprints,
  type BuildCustomDeviceInput,
  type InspectLibraryItemInput,
  type SearchLibraryFootprintsInput,
} from './tools/edaLibraryBuildService.js';
import {
  acquireWorkflowResources,
  closeWorkflowResources,
  collectWorkspaceExistingRefs,
  completeModuleLibraryBuild,
  inspectModuleLibraryStatus,
  readModuleArtifactSummary,
  readPlanFiles,
  recordServerElectricalEvidence,
  savePlanFiles,
  setPlanTaskStatus,
  submitModuleArtifact,
  type CompleteModuleLibraryBuildInput,
} from './tools/workflowService.js';
import {
  evaluatePcbHandoffRagGate,
  type RagCandidate,
  type RagPack,
  type RagPackBudget,
} from './tools/dualRagPacker.js';
import { getPartsMemoryService } from './tools/partsMemoryService.js';
import { getLcscCatalogStore, resetLcscCatalogStore, type CatalogParamFilter, type CatalogQueryScope } from './tools/lcscCatalogStore.js';
import { parseQuantity, resolveCanonicalKey, resolveCatalogPrefixes } from './tools/lcscParamParser.js';
import {
  getSubcircuitStore,
  type ModuleDomain,
  type ModuleSourceType,
  type ModuleTrustLevel,
  type VerificationReceipt,
} from './tools/subcircuitStore.js';
import {
  getLessonSkillStore,
  isValidLessonStage,
  VALID_LESSON_STAGES,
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
  /** Enforce Agent identity credentials on all RBAC-gated endpoints (defaults to process.env.EDA_STRICT_AGENT_IDENTITY === '1'). */
  strictAgentIdentity?: boolean;
  /** Optional control-plane secret override (otherwise loaded from EDA_CONTROL_SECRET or randomly generated and persisted to piAgentDir/.control-secret). */
  controlSecret?: string;
  /** Optional CLI transport override for deterministic HTTP integration tests (defaults to live EdaBridge). */
  pcbCliOverride?: {
    callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
  };
  /** Optional isolated SQLite path for Library 5 executable tool RAG (mainly for tests). */
  toolLibraryDbPath?: string;
}

export type StartDaemonOptions = DaemonOptions;

class InvalidJsonBodyError extends Error {
  constructor(message = '请求体不是合法的 JSON 对象') {
    super(message);
    this.name = 'InvalidJsonBodyError';
  }
}

const ALLOWED_MODULE_SOURCE_TYPES: ReadonlySet<ModuleSourceType> = new Set<ModuleSourceType>([
  'local',
  'oshwhub',
  'github_open_eda',
  'vendor_evb',
]);

const ALLOWED_MODULE_TRUST_LEVELS: ReadonlySet<ModuleTrustLevel> = new Set<ModuleTrustLevel>([
  'candidate',
  'community_verified',
  'verified',
  'board_proven',
]);

const MAX_KNOWLEDGE_SEARCH_LIMIT = 12;

function clampKnowledgeLimit(raw: unknown, fallback = 5, max = MAX_KNOWLEDGE_SEARCH_LIMIT): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(1, Math.min(max, Math.floor(raw)))
    : fallback;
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

let activeDaemonInstances = 0;

export async function startDaemon(
  options: DaemonOptions,
): Promise<{ port: number; close: () => Promise<void>; controlSecret: string }> {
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

  const strictAgentIdentity =
    options.strictAgentIdentity ?? process.env.EDA_STRICT_AGENT_IDENTITY === '1';
  const agentIdentityRegistry = new AgentIdentityRegistry({
    piAgentDir,
    controlSecret: options.controlSecret,
  });

  // V2-P1-03: Reference-counted ownership leases for shared SQLite stores, Rust worker & ORT neural models.
  // Never register an unbounded per-startDaemon process.once('exit') hook!
  activeDaemonInstances += 1;
  const releaseWorkflowResources = acquireWorkflowResources();
  const releaseRustWorkerLease = acquireRustWorkerLease();
  const releaseNeuralModelsLease = acquireNeuralModelsLease();
  let leasesReleased = false;
  const releaseAllLeases = async (): Promise<void> => {
    if (leasesReleased) return;
    leasesReleased = true;
    activeDaemonInstances = Math.max(0, activeDaemonInstances - 1);
    const isLastDaemon = activeDaemonInstances === 0;
    try { releaseWorkflowResources(); } catch { /* ignore */ }
    try { releaseRustWorkerLease(); } catch { /* ignore */ }
    try { releaseNeuralModelsLease(); } catch { /* ignore */ }
    if (isLastDaemon) {
      try { closeWorkflowResources(); } catch { /* ignore */ }
      try { resetLcscCatalogStore(); } catch { /* ignore */ }
      try { await drainAndShutdownRustWorker(); } catch { /* ignore */ }
      try { await shutdownNeuralModels(); } catch { /* ignore */ }
      try { resetDistilledRagCache(); } catch { /* ignore */ }
    }
  };

  const withCanvasLock = createCanvasMutex();

  const scheduler = new TaskGateScheduler(options.workspaceDir);
  const layoutGateTickets = new Map<
    string,
    {
      partitionKey: string;
      identity: PcbBoardIdentity;
      moduleId: string;
      dispatchEpoch?: number;
      boardRevision?: string;
    }
  >();
  const revokedLayoutGateTickets = new Map<
    string,
    {
      partitionKey: string;
      moduleId: string;
      reason: string;
      revokedAt: number;
    }
  >();
  const pcbGateRegistry = new PcbGateSchedulerRegistry({
    persistPath: path.join(piAgentDir, 'pcb-gate-state.json'),
    onBoardInvalidated: (key, reason) => {
      invalidateTicketsForBoard(key);
      for (const [ticketId, info] of Array.from(layoutGateTickets.entries())) {
        if (info.partitionKey === key) {
          layoutGateTickets.delete(ticketId);
          if (revokedLayoutGateTickets.size >= 512) {
            const oldest = revokedLayoutGateTickets.keys().next().value;
            if (oldest) revokedLayoutGateTickets.delete(oldest);
          }
          revokedLayoutGateTickets.set(ticketId, {
            partitionKey: key,
            moduleId: info.moduleId,
            reason,
            revokedAt: Date.now(),
          });
        }
      }
    },
  });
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
  if (!options.pcbCliOverride) {
    bridge.startCliAutoDetect();
  }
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
    options.pcbCliOverride ?? bridge,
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
    { gateRegistry: pcbGateRegistry },
  );
  const pcbPatchService = createPcbPatchService(options.pcbCliOverride ?? bridge, withCanvasLock, {
    resolveConstraintsForScene: (scene) => {
      const dir = resolveWorkspaceForProject(scene.target.project);
      return dir ? readPcbConstraints(dir) : null;
    },
    defaultWorkspaceDir: options.workspaceDir,
  });
  const ownedToolStore = new PcbToolLibraryStore(
    options.toolLibraryDbPath ?? path.join(piAgentDir, 'memory', 'tool-library.db'),
  );
  const blockFirst = createBlockFirstService({
    patchService: pcbPatchService,
    toolStore: ownedToolStore,
  });
  const pcbDfmService = createPcbDfmService({
    patchService: pcbPatchService,
    cli: options.pcbCliOverride ?? bridge,
    lock: withCanvasLock,
  });
  const pcbSimulateService = createPcbSimulateService({
    patchService: pcbPatchService,
  });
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

  const PUBLIC_READ_ONLY_HEALTH_ENDPOINTS = new Set([
    '/health',
    '/api/eda/environment',
    '/api/eda/pcb/rust-core/status',
    '/api/eda/neural/status',
  ]);
  const PCB_GATE_STATUS_ROLES = [
    'orchestrator',
    'audit',
    'pcb_handoff',
    'pcb_floorplan',
    'pcb_layout',
    'pcb_review',
    'general',
  ] as const;
  const PCB_CONSTRAINTS_READ_ROLES = [
    'orchestrator',
    'audit',
    'pcb_handoff',
    'pcb_floorplan',
    'pcb_layout',
    'pcb_review',
    'general',
  ] as const;
  const PCB_GATE_ACTION_POLICIES: Record<
    string,
    { allowedRoles: readonly string[]; checkModuleScope?: boolean }
  > = {
    mark_brief_ready: { allowedRoles: ['audit', 'pcb_handoff', 'pcb_floorplan', 'general'] },
    start_floorplan: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    lock_floorplan: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    lock_macro_workorders: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    dispatch_local: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    start_trunk: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    complete_trunk: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    reset: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'general'] },
    sync_board_revision: {
      allowedRoles: ['pcb_floorplan', 'orchestrator', 'audit', 'pcb_handoff', 'pcb_review', 'general'],
    },
    complete_local: { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true },
    fail_local: { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true },
    submit_module_digest: { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true },
    start_review: { allowedRoles: ['pcb_review', 'general'] },
    submit_review: { allowedRoles: ['pcb_review', 'general'] },
    complete_review: { allowedRoles: ['pcb_review', 'general'] },
    enqueue_dispatch: { allowedRoles: ['pcb_review', 'general'] },
    confirm_dispatch: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'pcb_review', 'general'] },
    confirm_redispatch: { allowedRoles: ['pcb_floorplan', 'orchestrator', 'pcb_review', 'general'] },
  };
  const AUTHENTICATED_GET_ROUTES = new Set([
    '/api/eda/projects',
    '/api/eda/lib/manifest',
    '/api/eda/lib/module-status',
    '/api/eda/pcb/brief',
    '/api/eda/pcb/proposals',
    '/api/eda/sch/electrical-verify',
    '/api/workflow/plan',
    '/api/workflow/module',
    '/api/knowledge/modules',
    '/api/knowledge/distilled',
    '/api/knowledge/lessons',
    '/api/memory/parts',
    '/api/memory/stats',
    '/api/memory/unified-reindex/status',
    '/api/memory/catalog-reindex/status',
    '/api/eda/worktrees',
    '/api/eda/migration/state',
    '/api/eda/migration/merge',
  ]);
  const READ_ONLY_POST_ROUTES = new Set([
    '/api/knowledge/modules/search',
    '/api/knowledge/lessons/search',
    '/api/knowledge/dispatch-recall',
    '/api/memory/parts/search',
    '/api/parts/search',
    '/api/parts/query',
    '/api/parts/datasheet',
    '/api/parts/ocr',
    '/api/parts/radar',
    '/api/vision/analyze',
    '/api/web/search',
    '/api/search/web',
    '/api/eda/cli/doc',
    '/api/eda/pcb/overview',
    '/api/eda/pcb/handoff/scan',
    '/api/eda/pcb/inspect-selection',
    '/api/eda/pcb/preview-copper',
    '/api/eda/pcb/voxel-map',
    '/api/eda/pcb/topology-matrix',
    '/api/eda/pcb/module-digests/load',
    '/api/eda/pcb/full-audit',
  ]);
  const KNOWLEDGE_MODULE_RESERVED_PATHS = new Set([
    '/api/knowledge/modules/search',
    '/api/knowledge/modules/instantiate',
    '/api/knowledge/modules/ingest',
    '/api/knowledge/modules/seed',
  ]);
  const KNOWLEDGE_LESSON_RESERVED_PATHS = new Set([
    '/api/knowledge/lessons/record',
    '/api/knowledge/lessons/search',
    '/api/knowledge/lessons/feedback',
  ]);

  const ensureEdaConnected = async (): Promise<boolean> => {
    if (bridge.getContext().connected) return true;
    return await bridge.probeCliNow(true);
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-Eda-Identity-Token, X-Eda-Agent-Role, X-Eda-Session-Id, X-Eda-Module-Id, X-Eda-Dispatch-Epoch, X-Eda-Caller',
    );
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlPath === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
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

    let cachedBodyState:
      | { ok: true; value: Record<string, unknown> }
      | { ok: false; error: unknown }
      | null = null;
    const readJsonBody = async (): Promise<Record<string, unknown>> => {
      if (cachedBodyState) {
        if (cachedBodyState.ok) return cachedBodyState.value;
        throw cachedBodyState.error;
      }
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          cachedBodyState = { ok: true, value: {} };
          return cachedBodyState.value;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (e) {
          throw new InvalidJsonBodyError(`JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new InvalidJsonBodyError('请求体须为 JSON 对象');
        }
        cachedBodyState = { ok: true, value: parsed as Record<string, unknown> };
        return cachedBodyState.value;
      } catch (err) {
        cachedBodyState = { ok: false, error: err };
        throw err;
      }
    };

    const resolvePcbBoardIdentity = (
      bodyObj?: Record<string, unknown>,
      query?: URLSearchParams,
      fallbackSceneTarget?: { project?: string; pcb?: string } | null,
    ): PcbBoardIdentity => {
      const idObj =
        bodyObj?.identity && typeof bodyObj.identity === 'object' && !Array.isArray(bodyObj.identity)
          ? (bodyObj.identity as Record<string, unknown>)
          : bodyObj?.gateIdentity &&
              typeof bodyObj.gateIdentity === 'object' &&
              !Array.isArray(bodyObj.gateIdentity)
            ? (bodyObj.gateIdentity as Record<string, unknown>)
            : undefined;
      const pickStr = (...vals: unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string' && v.trim()) return v.trim();
        }
        return undefined;
      };
      const workspacePath = pickStr(
        idObj?.workspacePath,
        idObj?.cwd,
        bodyObj?.workspacePath,
        bodyObj?.cwd,
        query?.get('workspacePath'),
        query?.get('cwd'),
      );
      const projectUuid = pickStr(
        idObj?.projectUuid,
        bodyObj?.projectUuid,
        query?.get('projectUuid'),
        fallbackSceneTarget?.project,
      );
      const pcbUuid = pickStr(
        idObj?.pcbUuid,
        bodyObj?.pcbUuid,
        query?.get('pcbUuid'),
        fallbackSceneTarget?.pcb,
      );
      const boardRevision = pickStr(
        idObj?.boardRevision,
        bodyObj?.boardRevision,
        query?.get('boardRevision'),
      );
      if (!workspacePath && !projectUuid && !pcbUuid) {
        const currentProj = projectsCache?.data.currentProjectUuid?.trim() || undefined;
        const fallbackWs = resolveWorkspaceForProject() ?? options.workspaceDir;
        return {
          ...(fallbackWs ? { workspacePath: fallbackWs } : {}),
          ...(currentProj ? { projectUuid: currentProj } : {}),
          ...(boardRevision ? { boardRevision } : {}),
        };
      }
      return {
        ...(workspacePath ? { workspacePath } : {}),
        ...(projectUuid ? { projectUuid } : {}),
        ...(pcbUuid ? { pcbUuid } : {}),
        ...(boardRevision ? { boardRevision } : {}),
      };
    };

    let clientDisconnected = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    });
    const isClientDisconnected = () => clientDisconnected || res.destroyed || res.writableEnded;
    const withReqCanvasLock = <T>(fn: () => Promise<T>): Promise<T> =>
      withCanvasLock(fn, { isCancelled: isClientDisconnected });

    const sendJson = (status: number, body: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    const extractScopeCandidates = (
      bodyObj?: Record<string, unknown>,
      query?: URLSearchParams,
      ticket?: string,
    ): { moduleIds: string[]; dispatchEpochs: number[] } => {
      const moduleIds: string[] = [];
      const dispatchEpochs: number[] = [];
      const pushMod = (v: unknown) => {
        if (typeof v === 'string' && v.trim()) {
          const s = v.trim();
          if (!moduleIds.includes(s)) moduleIds.push(s);
        }
      };
      const pushEpoch = (v: unknown) => {
        if (typeof v === 'number' && Number.isFinite(v)) {
          if (!dispatchEpochs.includes(v)) dispatchEpochs.push(v);
        } else if (typeof v === 'string' && v.trim()) {
          const n = Number(v.trim());
          if (Number.isFinite(n) && !dispatchEpochs.includes(n)) dispatchEpochs.push(n);
        }
      };
      const payloadObj =
        bodyObj?.payload && typeof bodyObj.payload === 'object' && !Array.isArray(bodyObj.payload)
          ? (bodyObj.payload as Record<string, unknown>)
          : undefined;
      const workOrderObj =
        bodyObj?.workOrder && typeof bodyObj.workOrder === 'object' && !Array.isArray(bodyObj.workOrder)
          ? (bodyObj.workOrder as Record<string, unknown>)
          : bodyObj?.work_order && typeof bodyObj.work_order === 'object' && !Array.isArray(bodyObj.work_order)
            ? (bodyObj.work_order as Record<string, unknown>)
            : undefined;
      const paramsObj =
        bodyObj?.params && typeof bodyObj.params === 'object' && !Array.isArray(bodyObj.params)
          ? (bodyObj.params as Record<string, unknown>)
          : undefined;
      pushMod(bodyObj?.moduleId);
      pushMod(bodyObj?.module_id);
      pushMod(bodyObj?.blockId);
      pushMod(bodyObj?.block_id);
      pushMod(paramsObj?.block_id);
      pushMod(paramsObj?.blockId);
      pushMod(payloadObj?.moduleId);
      pushMod(payloadObj?.module_id);
      pushMod(workOrderObj?.moduleId);
      pushMod(workOrderObj?.module_id);
      pushMod(query?.get('moduleId'));
      pushMod(query?.get('module_id'));
      pushMod(readHeaderValue(req.headers, 'x-eda-module-id'));
      pushEpoch(bodyObj?.dispatchEpoch);
      pushEpoch(bodyObj?.dispatch_epoch);
      pushEpoch(payloadObj?.dispatchEpoch);
      pushEpoch(payloadObj?.dispatch_epoch);
      pushEpoch(workOrderObj?.dispatchEpoch);
      pushEpoch(workOrderObj?.dispatch_epoch);
      pushEpoch(query?.get('dispatchEpoch'));
      pushEpoch(query?.get('dispatch_epoch'));
      pushEpoch(readHeaderValue(req.headers, 'x-eda-dispatch-epoch'));
      if (ticket) {
        const info = layoutGateTickets.get(ticket);
        if (info) {
          pushMod(info.moduleId);
          pushEpoch(info.dispatchEpoch);
        } else {
          const liveGate = pcbLayout.getTicketGateContext(ticket);
          if (liveGate) {
            pushMod(liveGate.moduleId);
            pushEpoch(liveGate.dispatchEpoch);
          }
          const liveWo = pcbLayout.getTicketContext(ticket)?.workOrder;
          if (liveWo?.moduleId) pushMod(liveWo.moduleId);
        }
      }
      return { moduleIds, dispatchEpochs };
    };

    const enforceAgentRbac = (params: {
      allowedRoles: readonly string[];
      body?: Record<string, unknown>;
      query?: URLSearchParams;
      ticket?: string;
      extraModuleId?: string;
      extraDispatchEpoch?: number;
      requireIdentityAlways?: boolean;
      extraAllowedRoles?: readonly string[];
      checkModuleScope?: boolean;
    }): { ok: true; resolved: Extract<ResolvedRequestIdentity, { ok: true }> } | { ok: false } => {
      const bodyRole = typeof params.body?.role === 'string' ? params.body.role : undefined;
      const resolved = agentIdentityRegistry.resolveRequestIdentity(req.headers, bodyRole, {
        ...(params.extraAllowedRoles ? { extraAllowedRoles: params.extraAllowedRoles } : {}),
      });
      const basePolicy = {
        allowedRoles: params.allowedRoles,
        requireIdentityAlways: params.requireIdentityAlways,
        strictMode: strictAgentIdentity,
        endpoint: urlPath,
      };
      if (!params.checkModuleScope) {
        const auth = agentIdentityRegistry.authorizeEndpoint(resolved, basePolicy);
        if (!auth.ok) {
          const hint =
            urlPath === '/api/knowledge/lessons/record' && auth.code === 'role_forbidden'
              ? '当前角色仅可记录候选经验，请将 trust_level 设为 "candidate" 重试（verified / board_proven 需审签角色晋级）'
              : undefined;
          sendJson(auth.status, {
            ok: false,
            code: auth.code,
            error: auth.error,
            ...(hint ? { hint } : {}),
          });
          return { ok: false };
        }
        return { ok: true, resolved: resolved as Extract<ResolvedRequestIdentity, { ok: true }> };
      }
      const { moduleIds, dispatchEpochs } = extractScopeCandidates(params.body, params.query, params.ticket);
      if (params.extraModuleId && !moduleIds.includes(params.extraModuleId)) {
        moduleIds.push(params.extraModuleId);
      }
      if (
        typeof params.extraDispatchEpoch === 'number' &&
        Number.isFinite(params.extraDispatchEpoch) &&
        !dispatchEpochs.includes(params.extraDispatchEpoch)
      ) {
        dispatchEpochs.push(params.extraDispatchEpoch);
      }
      const modList = moduleIds.length > 0 ? moduleIds : [undefined];
      const epList = dispatchEpochs.length > 0 ? dispatchEpochs : [undefined];
      for (const modId of modList) {
        for (const ep of epList) {
          const auth = agentIdentityRegistry.authorizeEndpoint(resolved, {
            ...basePolicy,
            ...(modId !== undefined ? { moduleId: modId } : {}),
            ...(ep !== undefined ? { dispatchEpoch: ep } : {}),
          });
          if (!auth.ok) {
            sendJson(auth.status, { ok: false, code: auth.code, error: auth.error });
            return { ok: false };
          }
        }
      }
      return { ok: true, resolved: resolved as Extract<ResolvedRequestIdentity, { ok: true }> };
    };

    if (urlPath === '/api/agent/identity/register' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      if (!agentIdentityRegistry.verifyControlSecret(readHeaderValue(req.headers, 'x-eda-control-secret'))) {
        sendJson(403, {
          ok: false,
          code: 'control_secret_required',
          error: '权限拒绝：/api/agent/identity/register 仅允许携带有效控制面密钥 x-eda-control-secret 的受控主控面调用',
        });
        return;
      }
      try {
        const body = await readJsonBody();
        const sessionId =
          typeof body.sessionId === 'string'
            ? body.sessionId
            : typeof body.session_id === 'string'
              ? body.session_id
              : '';
        const role = typeof body.role === 'string' ? body.role : '';
        const cwd = typeof body.cwd === 'string' ? body.cwd : undefined;
        const targetPage =
          typeof body.targetPage === 'string'
            ? body.targetPage
            : typeof body.target_page === 'string'
              ? body.target_page
              : undefined;
        const moduleId =
          typeof body.moduleId === 'string'
            ? body.moduleId
            : typeof body.module_id === 'string'
              ? body.module_id
              : undefined;
        const rawEpoch = body.dispatchEpoch ?? body.dispatch_epoch;
        const dispatchEpoch =
          typeof rawEpoch === 'number' && Number.isFinite(rawEpoch)
            ? rawEpoch
            : typeof rawEpoch === 'string' && rawEpoch.trim() && Number.isFinite(Number(rawEpoch))
              ? Number(rawEpoch)
              : undefined;
        const rawTtl = body.ttlMs ?? body.ttl_ms;
        const ttlMs = typeof rawTtl === 'number' && Number.isFinite(rawTtl) ? rawTtl : undefined;
        const issued = agentIdentityRegistry.registerSession({
          sessionId,
          role,
          ...(cwd ? { cwd } : {}),
          ...(targetPage ? { targetPage } : {}),
          ...(moduleId ? { moduleId } : {}),
          ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
        });
        sendJson(200, {
          ok: true,
          identityToken: issued.identityToken,
          identity: issued.identity,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/agent/identity/revoke' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      if (!agentIdentityRegistry.verifyControlSecret(readHeaderValue(req.headers, 'x-eda-control-secret'))) {
        sendJson(403, {
          ok: false,
          code: 'control_secret_required',
          error: '权限拒绝：/api/agent/identity/revoke 仅允许携带有效控制面密钥 x-eda-control-secret 的受控主控面调用',
        });
        return;
      }
      try {
        const body = await readJsonBody();
        const sessionId =
          typeof body.sessionId === 'string'
            ? body.sessionId
            : typeof body.session_id === 'string'
              ? body.session_id
              : undefined;
        const identityToken =
          typeof body.identityToken === 'string'
            ? body.identityToken
            : typeof body.identity_token === 'string'
              ? body.identity_token
              : undefined;
        const result = agentIdentityRegistry.revokeSession({ sessionId, identityToken });
        sendJson(200, {
          ok: true,
          revoked: result.revoked,
          ...(result.revokedSessionId ? { sessionId: result.revokedSessionId } : {}),
          ...(result.revokedJti ? { jti: result.revokedJti } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/agent/whoami' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const resolved = agentIdentityRegistry.resolveRequestIdentity(req.headers);
      if (!resolved.ok) {
        sendJson(resolved.status, { ok: false, code: resolved.code, error: resolved.error });
        return;
      }
      const rustCore = getRustCoreStatus();
      const neuralRaw = getNeuralModelStatus();
      const ragMeta = (() => {
        try {
          return getDistilledRagPackMeta();
        } catch {
          return null;
        }
      })();
      const ragStats = (ragMeta?.stats ?? {}) as Record<string, unknown>;
      const schemesStats = (ragStats.schemes ?? {}) as Record<string, unknown>;
      const submodulesStats = (ragStats.submodules ?? {}) as Record<string, unknown>;
      const ragSanitization = (ragMeta?.sanitization ?? {}) as Record<string, unknown>;
      const runtimeHealth = {
        rustCore: {
          available: rustCore.available,
          workerAlive: rustCore.workerAlive,
          gnnModelAvailable: rustCore.gnnModelAvailable,
          gnnTemplatesAvailable: rustCore.gnnTemplatesAvailable,
        },
        neuralModels: {
          enabled: neuralRaw.enabled,
          runtimeReady: neuralRaw.runtimeReady,
          manifestLoaded: Boolean(neuralRaw.manifestPath),
          providers: neuralRaw.providers,
          modelsTotal: neuralRaw.models.length,
          modelsPresent: neuralRaw.models.filter((m) => m.exists).length,
          models: neuralRaw.models.map((m) => ({
            id: m.id,
            roster: m.roster,
            version: m.version,
            exists: m.exists,
            shaVerified: m.shaVerified ?? null,
          })),
        },
        distilledRag: {
          available: Boolean(ragMeta),
          packId: ragMeta?.pack_id ?? null,
          schemaVersion: ragMeta?.schema_version ?? null,
          schemesCount:
            typeof ragStats.schemes_retained === 'number'
              ? ragStats.schemes_retained
              : typeof schemesStats.retained === 'number'
                ? schemesStats.retained
                : 0,
          submodulesCount:
            typeof ragStats.submodules_retained === 'number'
              ? ragStats.submodules_retained
              : typeof submodulesStats.retained === 'number'
                ? submodulesStats.retained
                : 0,
          verifiedZeroCompetitor:
            ragSanitization.verified_zero_competitor === true &&
            Number(ragSanitization.competitor_hits ?? -1) === 0,
          competitorHits: typeof ragSanitization.competitor_hits === 'number' ? ragSanitization.competitor_hits : null,
        },
      };
      const id = resolved.identity;
      const profile =
        id && Object.prototype.hasOwnProperty.call(ROLE_PROFILES, id.role)
          ? ROLE_PROFILES[id.role as CanonicalAgentRole]
          : null;
      sendJson(200, {
        ok: true,
        verified: resolved.verified,
        authMode: resolved.authMode,
        role: id?.role ?? null,
        canonicalStage: profile?.stage ?? null,
        canonicalStageRole: profile?.canonicalStageRole ?? null,
        displayName:
          profile?.displayName ?? (resolved.authMode === 'human_ui' ? 'Human Control Plane UI' : null),
        sessionId: id?.sessionId ?? null,
        cwd: id?.cwd ?? null,
        targetPage: id?.targetPage ?? null,
        moduleId: id?.moduleId ?? null,
        dispatchEpoch: id?.dispatchEpoch ?? null,
        allowedCapabilities: profile ? [...profile.allowedCapabilities] : [],
        forbiddenCapabilities: profile ? [...profile.forbiddenCapabilities] : [],
        runtimeHealth,
      });
      return;
    }

    // Centralized Deny-by-Default Route RBAC Dispatcher (P0-1 / P1-3 / P2-1):
    // Exempts ONLY documented public read-only health probes (GET) and control-plane
    // identity routes handled above. Every other /api/* route MUST pass RBAC before
    // any handler logic or EDA connectivity check executes.
    type DefaultRoutePolicy = {
      allowedRoles: readonly string[];
      requireIdentityAlways?: boolean;
      extraAllowedRoles?: readonly string[];
      checkModuleScope?: boolean;
      ticket?: string;
    };

    // Read-only builtin CLI inspection tools allowed for purified `pcb_review` (zero write/micro-op CLI!)
    const PCB_REVIEW_READONLY_CLI_TOOLS = new Set<string>([
      'cli.open_or_switch_pcb',
      'cli.board_info',
      'cli.board_outline_read',
      'cli.layers_stackup_read',
      'cli.design_rules_summary',
      'cli.components_summary_read',
      'cli.components_geometry_read',
      'cli.drc_ratlines_read',
    ]);

    const resolveToolsRunAllowedRoles = (body: Record<string, unknown> | undefined): readonly string[] => {
      const modeRaw = typeof body?.mode === 'string' ? body.mode.trim() : '';
      const tid = typeof body?.tool_id === 'string' ? body.tool_id.trim() : '';
      const hasDoc = Boolean(body?.doc_target || body?.doc_search || body?.doc_class);
      const hasScript = typeof body?.script === 'string' && body.script.trim().length > 0;
      const wantsApply = body?.apply === true;
      const inferredMode =
        modeRaw === 'cli_doc' || modeRaw === 'cli_script' || modeRaw === 'sandbox' || modeRaw === 'tool'
          ? modeRaw
          : hasDoc
            ? 'cli_doc'
            : tid
              ? 'tool'
              : 'sandbox';

      if (inferredMode === 'cli_doc' || inferredMode === 'cli_script') {
        // Purified 3-role architecture: full EasyEDA CLI & micro-ops belong to pcb_floorplan (NEVER pcb_review!)
        return ['pcb_floorplan', 'general'];
      }
      if (inferredMode === 'sandbox' || hasScript) {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'general'];
      }
      // mode === 'tool'
      const spec = tid ? blockFirst.getToolSpec(tid) : null;
      if (!spec) {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'general'];
      }
      if (spec.kind === 'cli_script') {
        // pcb_review may only execute allowlisted read-only inspection/tab-switch CLI recipes (never import/write scripts!)
        if (PCB_REVIEW_READONLY_CLI_TOOLS.has(tid)) {
          return ['pcb_floorplan', 'pcb_review', 'general'];
        }
        return ['pcb_floorplan', 'general'];
      }
      if (spec.kind === 'block') {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'general'];
      }
      if (spec.kind === 'analyze') {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'general'];
      }
      // spec.kind === 'patch' (routing/pour/silk/gloss/via): owned exclusively by pcb_floorplan & general!
      // NEVER pcb_layout (blocks staged patch forgery) and NEVER pcb_review (pure review/landing gatekeeper, zero micro-ops!).
      return ['pcb_floorplan', 'general'];
    };

    const resolveDefaultRoutePolicy = (
      method: string,
      routePath: string,
      body: Record<string, unknown> | undefined,
      query: URLSearchParams,
    ): DefaultRoutePolicy => {
      const bodyTicket =
        typeof body?.ticket === 'string' && body.ticket.trim()
          ? body.ticket.trim()
          : query.get('ticket')?.trim() || undefined;

      if (method === 'GET') {
        if (routePath === '/api/eda/pcb/ticket-context') {
          return {
            allowedRoles: ['pcb_layout', 'general'],
            checkModuleScope: true,
            ticket: bodyTicket,
          };
        }
        if (routePath === '/api/eda/pcb/gate/status') {
          return { allowedRoles: PCB_GATE_STATUS_ROLES };
        }
        if (routePath === '/api/eda/pcb/constraints') {
          return { allowedRoles: PCB_CONSTRAINTS_READ_ROLES };
        }
        if (routePath === '/api/eda/pcb/layout') {
          return { allowedRoles: ['pcb_layout', 'general'] };
        }
        if (
          AUTHENTICATED_GET_ROUTES.has(routePath) ||
          eprj3ReadRoutes.has(routePath) ||
          (routePath.startsWith('/api/knowledge/modules/') && !KNOWLEDGE_MODULE_RESERVED_PATHS.has(routePath)) ||
          (routePath.startsWith('/api/knowledge/lessons/') && !KNOWLEDGE_LESSON_RESERVED_PATHS.has(routePath)) ||
          /^\/api\/memory\/parts\/[^/]+$/.test(routePath)
        ) {
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        return { allowedRoles: [] };
      }

      if (method === 'POST') {
        if (routePath === '/api/knowledge/schemes/search') {
          return { allowedRoles: ['orchestrator', 'selection', 'audit', 'pcb_handoff', 'general'] };
        }
        if (READ_ONLY_POST_ROUTES.has(routePath) || routePath.startsWith('/api/eda/inspect/')) {
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        if (routePath === '/api/eda/pcb/constraints') {
          if (body?.action === 'read') {
            return { allowedRoles: PCB_CONSTRAINTS_READ_ROLES };
          }
          const touchesLocks = body?.locked_refs !== undefined;
          const hasDesignConstraintFields =
            body?.assembly_sides !== undefined ||
            body?.default_via_hole_mm !== undefined ||
            body?.default_via_diameter_mm !== undefined ||
            body?.default_via === true ||
            Array.isArray(body?.net_rules) ||
            Array.isArray(body?.assembly_clearances) ||
            Array.isArray(body?.protected_exits) ||
            Array.isArray(body?.priority_targets) ||
            Array.isArray(body?.pin_name_overrides);
          if (!touchesLocks && hasDesignConstraintFields) {
            return { allowedRoles: ['pcb_floorplan', 'pcb_layout', 'general'], checkModuleScope: true };
          }
          return { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true };
        }
        if (routePath === '/api/eda/pcb/handoff/save') {
          return { allowedRoles: ['audit', 'pcb_handoff', 'general'] };
        }
        if (
          routePath === '/api/eda/pcb/ticket-context' ||
          routePath === '/api/eda/pcb/trial-edit' ||
          routePath === '/api/eda/pcb/voxel-plan' ||
          routePath === '/api/eda/pcb/export-module-digest'
        ) {
          return {
            allowedRoles: ['pcb_layout', 'general'],
            checkModuleScope: true,
            ticket: bodyTicket,
          };
        }
        if (routePath === '/api/eda/pcb/layout') {
          const layoutAct = typeof body?.action === 'string' ? body.action.trim() : '';
          return {
            allowedRoles:
              layoutAct === 'confirm' || layoutAct === 'confirmCombined'
                ? ['general']
                : ['pcb_layout', 'general'],
            checkModuleScope: true,
            ticket: bodyTicket,
          };
        }
        if (
          routePath === '/api/eda/pcb/floorplan/preview' ||
          routePath === '/api/eda/pcb/floorplan/save' ||
          routePath === '/api/eda/pcb/floorplan/draft' ||
          routePath === '/api/eda/pcb/board-outline' ||
          routePath === '/api/eda/pcb/trunk-route/preview'
        ) {
          return { allowedRoles: ['pcb_floorplan', 'general'] };
        }
        if (routePath === '/api/eda/pcb/blocks/pack') {
          return {
            allowedRoles:
              body?.apply === true ? ['general'] : ['pcb_floorplan', 'pcb_review', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/blocks/build') {
          return {
            allowedRoles: ['pcb_floorplan', 'pcb_layout', 'general'],
            checkModuleScope: body?.action !== 'list' && !(body?.action === 'delete' && body?.clear_all === true),
          };
        }
        if (routePath === '/api/eda/pcb/tools/save') {
          return {
            allowedRoles:
              body?.kind === 'cli_script' || body?.kind === 'patch'
                ? ['pcb_floorplan', 'general']
                : ['pcb_floorplan', 'pcb_layout', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/tools/search') {
          return { allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/pcb/tools/spec') {
          const wantsSource = body?.include_source === true;
          return {
            allowedRoles: wantsSource
              ? ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'general']
              : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'audit', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/tools/run') {
          return {
            allowedRoles: resolveToolsRunAllowedRoles(body),
            checkModuleScope: true,
          };
        }
        if (
          routePath === '/api/eda/pcb/patch' ||
          routePath === '/api/eda/pcb/dfm' ||
          routePath === '/api/eda/pcb/simulate'
        ) {
          return { allowedRoles: ['pcb_review', 'general'] };
        }
        if (routePath === '/api/eda/pcb/workorder/reconcile') {
          return { allowedRoles: ['audit', 'pcb_handoff', 'pcb_floorplan', 'general'] };
        }
        if (routePath === '/api/eda/pcb/passive-array/plan') {
          return { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true };
        }
        if (routePath === '/api/eda/pcb/gate/status') {
          if (body?.action === undefined || body?.action === 'status') {
            return { allowedRoles: PCB_GATE_STATUS_ROLES };
          }
          if (typeof body?.action === 'string') {
            const action = body.action.trim();
            if (action === 'record_verified_workorders') {
              // Allow authenticated callers through to the handler's unconditional 403 forbidden_internal_action
              // while still rejecting anonymous callers under strictAgentIdentity=true.
              return { allowedRoles: CANONICAL_AGENT_ROLES };
            }
            const actionPolicy = PCB_GATE_ACTION_POLICIES[action];
            if (actionPolicy) {
              return {
                allowedRoles: actionPolicy.allowedRoles,
                checkModuleScope: actionPolicy.checkModuleScope,
              };
            }
          }
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        if (routePath === '/api/eda/rpc') {
          const mode = body?.mode === 'mutate' ? 'mutate' : 'query';
          return {
            allowedRoles: mode === 'mutate' ? ['script'] : CANONICAL_AGENT_ROLES,
            requireIdentityAlways: mode === 'mutate',
          };
        }
        if (routePath === '/api/eda/lib/search-footprint' || routePath === '/api/eda/lib/inspect') {
          return { allowedRoles: ['library', 'selection', 'orchestrator', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/lib/build-device' || routePath === '/api/eda/lib/complete-module') {
          return { allowedRoles: ['library', 'general'], requireIdentityAlways: true };
        }
        if (routePath === '/api/eda/sch/electrical-verify') {
          return { allowedRoles: ['selection', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/sch/audit') {
          return { allowedRoles: ['audit', 'script', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/eda/sch/tidy') {
          return { allowedRoles: ['script', 'audit'], requireIdentityAlways: true };
        }
        if (routePath === '/api/eda/sch/ensure-page') {
          return {
            allowedRoles: ['orchestrator', 'script', 'audit', 'system'],
            requireIdentityAlways: true,
            extraAllowedRoles: ['system'],
          };
        }
        if (routePath.startsWith('/api/eda/sch/')) {
          const allowedRoles =
            routePath === '/api/eda/sch/connect' || routePath === '/api/eda/sch/edit'
              ? ['script', 'audit']
              : ['script'];
          return { allowedRoles, requireIdentityAlways: true };
        }
        if (routePath === '/api/workflow/plan') {
          return { allowedRoles: ['orchestrator', 'general'] };
        }
        if (routePath === '/api/workflow/artifact' || routePath === '/api/workflow/task-status') {
          return { allowedRoles: ['orchestrator', 'selection', 'library', 'script', 'audit', 'general'] };
        }
        if (routePath === '/api/knowledge/lessons/record') {
          const rawTrust =
            typeof body?.trust_level === 'string'
              ? body.trust_level.trim().toLowerCase()
              : typeof body?.trustLevel === 'string'
                ? body.trustLevel.trim().toLowerCase()
                : body?.kind === 'guideline'
                  ? 'verified'
                  : 'candidate';
          if (rawTrust === 'verified' || rawTrust === 'board_proven') {
            return { allowedRoles: ['audit', 'pcb_review', 'orchestrator'] };
          }
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        if (routePath === '/api/knowledge/lessons/feedback') {
          return { allowedRoles: ['pcb_review', 'audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/knowledge/modules/instantiate') {
          return { allowedRoles: ['selection', 'audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/knowledge/modules/ingest') {
          return { allowedRoles: ['audit', 'orchestrator', 'selection', 'general'] };
        }
        if (routePath === '/api/knowledge/modules/seed') {
          return { allowedRoles: ['orchestrator', 'general'] };
        }
        if (routePath.startsWith('/api/knowledge/modules/') && routePath.endsWith('/verify')) {
          return { allowedRoles: ['audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/memory/parts' || routePath === '/api/parts/datasheet-facts') {
          return { allowedRoles: ['selection', 'library', 'audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/eda/neural/reload' || routePath === '/api/eda/neural/test') {
          return { allowedRoles: [] };
        }
        // Admin/maintenance mutations (memory reindex/compact/merge/restore/export/space/test,
        // ocr/vision test, proposals/dismiss, migration/*, workspace/*, worktrees) + deny-by-default fallback:
        return { allowedRoles: [] };
      }

      if (method === 'PATCH' || method === 'DELETE') {
        if (
          routePath.startsWith('/api/knowledge/modules/') &&
          !KNOWLEDGE_MODULE_RESERVED_PATHS.has(routePath) &&
          !routePath.endsWith('/verify')
        ) {
          return { allowedRoles: ['audit', 'orchestrator', 'general'] };
        }
        if (
          routePath.startsWith('/api/knowledge/lessons/') &&
          !KNOWLEDGE_LESSON_RESERVED_PATHS.has(routePath)
        ) {
          if (method === 'PATCH') {
            const rawTrust =
              typeof body?.trust_level === 'string'
                ? body.trust_level.trim().toLowerCase()
                : typeof body?.trustLevel === 'string'
                  ? body.trustLevel.trim().toLowerCase()
                  : '';
            if (rawTrust === 'verified' || rawTrust === 'board_proven') {
              return { allowedRoles: ['audit', 'pcb_review', 'orchestrator'] };
            }
          }
          return { allowedRoles: ['audit', 'pcb_review', 'orchestrator', 'general'] };
        }
        // Admin/maintenance PATCH/DELETE (e.g. /api/memory/parts/:id, /api/eda/migration/staging) + fallback:
        return { allowedRoles: [] };
      }

      // Deny-by-default fallback for any other HTTP method (e.g. PUT) under /api/*
      return { allowedRoles: [] };
    };

    const enforceDefaultRouteRbac = async (): Promise<boolean> => {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method === 'GET' && PUBLIC_READ_ONLY_HEALTH_ENDPOINTS.has(urlPath)) {
        return true;
      }
      if (urlPath === '/api/eda/pcb/layout') {
        // Server-to-server only. Never inherit wildcard CORS even on 403 RBAC denials.
        res.removeHeader('Access-Control-Allow-Origin');
        res.setHeader('Cache-Control', 'no-store');
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      const isBinaryUpload =
        method === 'POST' &&
        urlPath === '/api/memory/merge-package' &&
        contentType.includes('application/octet-stream');

      let body: Record<string, unknown> | undefined;
      if (method !== 'GET' && method !== 'HEAD' && !isBinaryUpload) {
        try {
          body = await readJsonBody();
        } catch {
          // Malformed JSON: still enforce header-level RBAC before letting authorized callers hit handler 400.
          const headerPolicy = resolveDefaultRoutePolicy(method, urlPath, undefined, reqUrl.searchParams);
          return enforceAgentRbac({
            allowedRoles: headerPolicy.allowedRoles,
            query: reqUrl.searchParams,
            ticket: headerPolicy.ticket,
            requireIdentityAlways: headerPolicy.requireIdentityAlways,
            extraAllowedRoles: headerPolicy.extraAllowedRoles,
            checkModuleScope: headerPolicy.checkModuleScope,
          }).ok;
        }
      }

      const policy = resolveDefaultRoutePolicy(method, urlPath, body, reqUrl.searchParams);
      return enforceAgentRbac({
        allowedRoles: policy.allowedRoles,
        body,
        query: reqUrl.searchParams,
        ticket: policy.ticket,
        requireIdentityAlways: policy.requireIdentityAlways,
        extraAllowedRoles: policy.extraAllowedRoles,
        checkModuleScope: policy.checkModuleScope,
      }).ok;
    };

    if (urlPath.startsWith('/api/') && !(await enforceDefaultRouteRbac())) {
      return;
    }

    if (urlPath === '/api/eda/projects' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      const force = (req.url ?? '').includes('force=1');
      const payload = await fetchEdaProjects(force);
      res.end(JSON.stringify(payload));
      return;
    }

    if (urlPath === '/api/eda/pcb/overview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        const sessions = await listPcbGuiSessions(options.pcbCliOverride ?? bridge).catch(() => []);
        const brief = cwd ? readPcbBrief(cwd) : null;
        let activeBoard: Record<string, unknown> | undefined;
        let captureError: string | undefined;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        if (sessions.length > 0 && (requestedSession || sessions.length === 1)) {
          try {
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
            const boardW =
              Math.round((snap.scene.board.maxXNm - snap.scene.board.minXNm) / 10_000) / 100;
            const boardH =
              Math.round((snap.scene.board.maxYNm - snap.scene.board.minYNm) / 10_000) / 100;
            const selectedRefs = snap.scene.parts
              .filter((p) => snap.scene.selected.includes(p.id))
              .map((p) => p.ref);
            const nets = new Set<string>();
            let totalFootprintAreaMm2 = 0;
            let maxPartSpanMm = 0;
            for (const p of snap.scene.parts) {
              for (const pin of p.pins) if (pin.net) nets.add(pin.net);
              if (p.addIntoBom !== false) {
                const wMm = Math.max(0.4, (p.bounds.maxXNm - p.bounds.minXNm) / 1e6);
                const hMm = Math.max(0.4, (p.bounds.maxYNm - p.bounds.minYNm) / 1e6);
                totalFootprintAreaMm2 += wMm * hMm;
                maxPartSpanMm = Math.max(maxPartSpanMm, wMm, hMm);
              }
            }
            activeBoard = {
              session: snap.session,
              title: snap.title,
              pcb_id: snap.scene.target.pcb.slice(-8),
              pcb_uuid: snap.scene.target.pcb,
              project_uuid: snap.scene.target.project,
              has_board_outline: true,
              board_outline_kind: snap.scene.boardOutlineKind ?? 'rect',
              ...(snap.scene.boardAreaMm2 !== undefined ? { board_area_mm2: snap.scene.boardAreaMm2 } : {}),
              ...(snap.scene.boardHoles?.length ? { board_holes_count: snap.scene.boardHoles.length } : {}),
              board_mm: {
                min_x: Math.round((snap.scene.board.minXNm / 1e6) * 100) / 100,
                min_y: Math.round((snap.scene.board.minYNm / 1e6) * 100) / 100,
                max_x: Math.round((snap.scene.board.maxXNm / 1e6) * 100) / 100,
                max_y: Math.round((snap.scene.board.maxYNm / 1e6) * 100) / 100,
                width: boardW,
                height: boardH,
              },
              part_count: snap.scene.parts.length,
              net_count: nets.size,
              total_footprint_area_mm2: Math.round(totalFootprintAreaMm2 * 100) / 100,
              max_part_span_mm: Math.round(maxPartSpanMm * 100) / 100,
              recommended_board_sizes_mm: estimateRecommendedBoardSizesMm(totalFootprintAreaMm2, maxPartSpanMm),
              selected_refs: selectedRefs,
            };
          } catch (err) {
            captureError = err instanceof Error ? err.message : String(err);
            // If PCB is open but simply missing a board outline yet, probe component stats so PCB Orchestrator can discuss board size immediately
            if (/板框|Layer 11|边框层/i.test(captureError)) {
              try {
                const probe = await probePcbWithoutOutline(
                  options.pcbCliOverride ?? bridge,
                  withCanvasLock,
                  requestedSession,
                );
                if (probe) {
                  activeBoard = probe as unknown as Record<string, unknown>;
                }
              } catch {
                /* keep captureError */
              }
            }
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
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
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
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
            pcbScene = snap.scene;
          } catch (err) {
            pcbNote = err instanceof Error ? err.message : String(err);
          }
        }
        const scan = scanProjectForPcbHandoff(cwd, pcbScene);
        if (
          pcbScene &&
          ((scan.pcb?.decoupling_candidates?.length ?? 0) > 0 ||
            (scan.pcb?.anchors_and_ics?.length ?? 0) > 0)
        ) {
          try {
            const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2500 });
            const reqIdentity = agentIdentityRegistry.resolveRequestIdentity(
              req.headers,
              typeof body.role === 'string' ? body.role : undefined,
            );
            const callerRole = reqIdentity.ok ? (reqIdentity.identity?.role ?? null) : null;
            const canPersistHints =
              !callerRole ||
              callerRole === 'audit' ||
              callerRole === 'pcb_handoff' ||
              callerRole === 'pcb_floorplan' ||
              callerRole === 'general';
            if (cwd && canPersistHints && schPlacements.size > 0) {
              // Only persist hints when collected schematic refs significantly overlap the open PCB (prevents cross-project poisoning)
              const pcbRefSet = new Set(pcbScene.parts.map((p) => p.ref.trim().toUpperCase()));
              let overlap = 0;
              for (const k of schPlacements.keys()) {
                if (pcbRefSet.has(k.trim().toUpperCase())) overlap += 1;
              }
              if (overlap >= Math.min(3, Math.ceil(pcbRefSet.size * 0.3))) {
                saveSchematicLayoutHints(cwd, readOnlyPlacementsToMacroHints(schPlacements), pcbScene.target?.project);
              }
            }
            const gnnHints = await analyzeBoardDecouplingGnn(pcbScene, {
              schPlacements: schPlacements.size > 0 ? schPlacements : undefined,
            });
            if (gnnHints.size > 0 && scan.pcb) {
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
              for (const passive of scan.pcb.signal_passives) {
                const hint = gnnHints.get(passive.ref.toUpperCase());
                if (hint) {
                  Object.assign(passive, {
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
        if (!enforceAgentRbac({ allowedRoles: ['audit', 'pcb_handoff', 'general'], body }).ok) {
          return;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const hasPcbRag =
          body.pcb_rag_pack !== undefined ||
          body.pcbRagPack !== undefined ||
          body.pcb_rag_candidates !== undefined ||
          body.pcbRagCandidates !== undefined;
        let pcbRagResult: ReturnType<typeof evaluatePcbHandoffRagGate> | undefined;
        if (hasPcbRag) {
          const rawPack = (body.pcb_rag_pack ?? body.pcbRagPack) as RagPack | undefined;
          const rawCandidates = (body.pcb_rag_candidates ?? body.pcbRagCandidates) as RagCandidate[] | undefined;
          const rawBudget = (body.pcb_rag_budget ?? body.pcbRagBudget) as Partial<RagPackBudget> | undefined;
          const ragHumanConfirmed =
            typeof body.rag_human_confirmed === 'boolean'
              ? body.rag_human_confirmed
              : typeof body.ragHumanConfirmed === 'boolean'
                ? body.ragHumanConfirmed
                : undefined;
          const ragConfirmedSnapshotVersion =
            typeof body.rag_confirmed_snapshot_version === 'string'
              ? body.rag_confirmed_snapshot_version
              : typeof body.ragConfirmedSnapshotVersion === 'string'
                ? body.ragConfirmedSnapshotVersion
                : undefined;
          pcbRagResult = evaluatePcbHandoffRagGate({
            ...(rawPack && typeof rawPack === 'object' ? { pcbRagPack: rawPack } : {}),
            ...(Array.isArray(rawCandidates) ? { pcbRagCandidates: rawCandidates } : {}),
            ...(rawBudget && typeof rawBudget === 'object' ? { pcbRagBudget: rawBudget } : {}),
            ...(ragHumanConfirmed !== undefined ? { ragHumanConfirmed } : {}),
            ...(ragConfirmedSnapshotVersion !== undefined ? { ragConfirmedSnapshotVersion } : {}),
          });
          if (!pcbRagResult.gate.allowed) {
            sendJson(409, {
              ok: false,
              needs_human_confirm: true,
              error:
                pcbRagResult.gate.reason ??
                'PCB Handoff Dual-RAG 存在溢出硬锚或证据冲突，需人工确认快照版本后方可保存',
              rag_pack: {
                snapshotVersion: pcbRagResult.gate.snapshotVersion,
                droppedIds: pcbRagResult.gate.droppedIds,
                conflicts: pcbRagResult.gate.conflicts,
                warnings: pcbRagResult.gate.warnings,
                gateAllowed: false,
                gateReason: pcbRagResult.gate.reason,
                rejectedNonPcbCount: pcbRagResult.rejectedNonPcbCount,
              },
            });
            return;
          }
        }
        const payload =
          typeof body.brief_yaml === 'string' && body.brief_yaml.trim()
            ? (await import('yaml')).parse(body.brief_yaml)
            : body.brief;
        const BRIEF_TOP_KEYS = new Set([
          'schema_version',
          'source',
          'project_name',
          'pcb_id',
          'generated_at',
          'modules',
          'nets',
          'decoupling_and_peripherals',
          'pin_functions',
          'uncertain_items',
          'dnp_refs',
          'notes',
        ]);
        const strippedUnknownKeys =
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? Object.keys(payload as Record<string, unknown>).filter((k) => !BRIEF_TOP_KEYS.has(k))
            : [];
        const saved = savePcbBrief(cwd, payload);
        let ragPackMeta: Record<string, unknown> | undefined;
        if (pcbRagResult) {
          const ragPackPath = path.join(cwd, '.eda-agent', 'pcb-handoff.rag-pack.json');
          await fs.mkdir(path.dirname(ragPackPath), { recursive: true });
          await fs.writeFile(
            ragPackPath,
            JSON.stringify(
              {
                snapshotVersion: pcbRagResult.gate.snapshotVersion,
                stage: 'pcb',
                packedIds: pcbRagResult.gate.packedIds,
                droppedIds: pcbRagResult.gate.droppedIds,
                dropped: pcbRagResult.pack.dropped,
                conflicts: pcbRagResult.pack.conflicts,
                warnings: pcbRagResult.gate.warnings,
                needsHumanConfirm: pcbRagResult.pack.needsHumanConfirm,
                gateAllowed: true,
                totalChars: pcbRagResult.pack.totalChars,
                rejectedNonPcbCount: pcbRagResult.rejectedNonPcbCount,
                createdAt: Date.now(),
              },
              null,
              2,
            ) + '\n',
            'utf8',
          );
          ragPackMeta = {
            snapshotVersion: pcbRagResult.gate.snapshotVersion,
            packedIds: pcbRagResult.gate.packedIds,
            droppedIds: pcbRagResult.gate.droppedIds,
            conflicts: pcbRagResult.gate.conflicts,
            warnings: pcbRagResult.gate.warnings,
            needsHumanConfirm: pcbRagResult.pack.needsHumanConfirm,
            gateAllowed: true,
            rejectedNonPcbCount: pcbRagResult.rejectedNonPcbCount,
            packPath: ragPackPath.replace(/\\/g, '/'),
          };
        }
        sendJson(200, {
          ok: true,
          yaml_path: saved.yamlPath,
          md_path: saved.mdPath,
          ...(ragPackMeta ? { rag_pack: ragPackMeta } : {}),
          ...(strippedUnknownKeys.length > 0
            ? {
                stripped_unknown_keys: strippedUnknownKeys,
                warnings: [
                  `以下非标准顶层字段未在 PcbBriefSchema 中定义，已忽略：${strippedUnknownKeys.join(', ')}（补充说明请统一写入顶层 notes，模块规则写入 modules[].layout_guidelines / refs / dnp_refs / archetype）。`,
                ],
              }
            : {}),
          summary: {
            source: saved.brief.source,
            project_name: saved.brief.project_name,
            modules: saved.brief.modules.length,
            nets: saved.brief.nets.length,
            peripherals: saved.brief.decoupling_and_peripherals.length,
            pin_functions: saved.brief.pin_functions.length,
            dnp_refs: saved.brief.dnp_refs.length,
            unverified_uncertain: saved.brief.uncertain_items.filter((u) => !u.verified).length,
          },
        });
      } catch (e) {
        const zodIssues =
          e && typeof e === 'object' && Array.isArray((e as { issues?: unknown[] }).issues)
            ? ((e as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues)
            : null;
        if (zodIssues) {
          const lines = zodIssues.slice(0, 12).map((iss) => {
            const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
            return `${p}: ${iss.message ?? 'invalid'}`;
          });
          sendJson(400, {
            ok: false,
            error: `PcbBriefSchema 校验失败（共 ${zodIssues.length} 项）：${lines.join('；')}`,
            expected_schema:
              "顶层字段：{ schema_version:'pcb-brief/v1', source:'agent_contract'|'human_schematic'|'hybrid'(枚举字符串), project_name(必填), pcb_id?, modules:[{id,name,role?,archetype?:'ic_star'|'passive_array'|'power_loop'|'hybrid_bank',anchor_refs[],refs[],dnp_refs[],power_domains[],layout_guidelines:[string|{lesson_id?,rule}],isolation_note?,summary?}], nets:[{name,signal_class:'clock'|'diff_pair'|'analog_sensitive'|'rf'|'power_rail'|'power_gnd'|'high_speed'|'reset_ctrl'|'gpio'|'misc',priority:'critical'|'high'|'normal'|'low',module_ids[],source_pin?,sink_pins[],current_ma?,trace_width_mm?,clearance_mm?,diff_peer?,route_note?}], decoupling_and_peripherals:[{ref,value?,role:'decoupling'|'series'|'pullup'|'pulldown'|'rc_filter'|'bias'|'feed'|'termination'|'other',target_ic,target_pin?,target_pin_name?,net(必填),return_net?,priority_near?,dnp?,verified,uncertain_reason?}], pin_functions:[{ref,pin,name,net?,note?}], uncertain_items:[{id,target(必填),question(必填),candidates[],resolved_answer?,verified}], dnp_refs[], notes? }。推荐直接传结构化 JSON 对象参数 `brief`（免手写长 YAML 缩进错误）。",
          });
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          sendJson(400, {
            ok: false,
            error: `${msg}（提示：若为长 YAML 缩进/语法错误，推荐改传结构化 JSON 对象参数 \`brief\`，由服务端自动序列化为合法 YAML）`,
          });
        }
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

    if (urlPath === '/api/eda/pcb/ticket-context' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = req.method === 'POST' ? await readJsonBody() : undefined;
        const ticket =
          reqUrl.searchParams.get('ticket')?.trim() ||
          (typeof body?.ticket === 'string' ? body.ticket.trim() : '') ||
          '';
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            query: reqUrl.searchParams,
            ticket: ticket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return;
        }
        const shouldRenew = reqUrl.searchParams.get('renew') === '1' || body?.renew === true;
        if (ticket && shouldRenew) {
          pcbLayout.renewTicket(ticket);
        }
        const ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
        if (!ctx) {
          const reqMod =
            (typeof body?.moduleId === 'string' && body.moduleId.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            undefined;
          const latestTicket = pcbLayout.getLatestTicketForSession(undefined, reqMod);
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

    const formatMicroSummaryForApi = (m: MicroPlacementMetadata) => ({
      tier: m.tier,
      tier_reason: m.tierReason,
      flow_model_id: m.flowModelId,
      judge_model_id: m.judgeModelId,
      k_sampled: m.kSampled,
      k_legalized: m.kLegalized,
      nms_triggered: m.nmsTriggered,
      nms_pair_distance_mm: m.nmsPairDistanceMm,
      winner_source: m.winnerSource,
      winner_label: m.winnerLabel,
      neural_beat_relaxed: m.neuralBeatRelaxed,
      ...(m.fallbackReason ? { fallback_reason: m.fallbackReason } : {}),
      candidates: m.candidates.map((c) => ({
        label: c.label,
        source: c.source,
        critic_score: c.criticScore,
        pref_score: c.prefScore,
        routed: `${c.physical.routedConns}/${c.physical.totalConns}`,
        vias: c.physical.numVias,
        wire_mm: c.physical.wirelengthMm,
        route_engine: c.physical.routeEngine,
      })),
      timings_ms: m.timingsMs,
    });

    const migrateLayoutGateTicket = (oldTicket: string | undefined, newTicket: string | null | undefined) => {
      if (!newTicket || oldTicket === newTicket) return;
      const prev = oldTicket ? layoutGateTickets.get(oldTicket) : undefined;
      if (prev) {
        layoutGateTickets.delete(oldTicket!);
        layoutGateTickets.set(newTicket, prev);
        return;
      }
      const liveGate = pcbLayout.getTicketGateContext(newTicket);
      if (liveGate?.moduleId && liveGate.identity) {
        layoutGateTickets.set(newTicket, {
          partitionKey: liveGate.partitionKey,
          identity: liveGate.identity,
          moduleId: liveGate.moduleId,
          dispatchEpoch: liveGate.dispatchEpoch,
          boardRevision: liveGate.boardRevision,
        });
      }
    };

    const formatMicroJudgeForApi = (report: MicroJudgeReport | MicroJudgeDiffReport) => {
      const isDiff = 'score_delta' in report;
      const hasResolved = isDiff && report.resolved_alerts.length > 0;
      const newAlertKeys = isDiff ? report.new_alerts.map((a) => `${a.ref}:${a.defect}`) : [];
      const hasNew = newAlertKeys.length > 0;
      const hasAlerts = report.alerts.length > 0;
      return {
        status: report.status,
        judge_model_id: report.judge_model_id,
        layout_score: report.layout_score,
        ...(isDiff ? { score_delta: report.score_delta } : {}),
        pref_score: report.pref_score,
        ...(isDiff ? { pref_delta: report.pref_delta } : {}),
        pred_routed_ratio: report.pred_routed_ratio,
        pred_vias: report.pred_vias,
        ...(hasResolved ? { resolved_alerts: report.resolved_alerts } : {}),
        ...(hasNew ? { new_alerts: newAlertKeys } : {}),
        ...(hasAlerts ? { alerts: report.alerts } : {}),
        latency_ms: report.latency_ms,
      };
    };

    if (urlPath === '/api/eda/pcb/inspect-selection' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rawLayoutMode =
          typeof body.layout_mode === 'string' && body.layout_mode.trim()
            ? body.layout_mode.trim()
            : typeof body.layoutMode === 'string' && body.layoutMode.trim()
              ? body.layoutMode.trim()
              : undefined;
        if (rawLayoutMode !== undefined && rawLayoutMode !== 'relaxed' && rawLayoutMode !== 'compact') {
          sendJson(400, { ok: false, error: `layout_mode 参数无效（期望 relaxed 或 compact，收到 ${rawLayoutMode}）` });
          return;
        }
        const reqLayoutMode = rawLayoutMode as 'relaxed' | 'compact' | undefined;

        const rawMicroTier =
          typeof body.micro_tier === 'string' && body.micro_tier.trim()
            ? body.micro_tier.trim()
            : typeof body.microTier === 'string' && body.microTier.trim()
              ? body.microTier.trim()
              : undefined;
        if (rawMicroTier !== undefined && rawMicroTier !== 'auto' && rawMicroTier !== 'fast' && rawMicroTier !== 'turbo') {
          sendJson(400, { ok: false, error: `micro_tier 参数无效（期望 auto / fast / turbo，收到 ${rawMicroTier}）` });
          return;
        }
        const reqMicroTier = rawMicroTier as MicroTierRequest | undefined;

        const rawJudgeMode =
          typeof body.judge_mode === 'string' && body.judge_mode.trim()
            ? body.judge_mode.trim()
            : typeof body.microJudgeMode === 'string' && body.microJudgeMode.trim()
              ? body.microJudgeMode.trim()
              : undefined;
        if (rawJudgeMode !== undefined && rawJudgeMode !== 'balanced' && rawJudgeMode !== 'copper') {
          sendJson(400, { ok: false, error: `judge_mode 参数无效（期望 balanced / copper，收到 ${rawJudgeMode}）` });
          return;
        }
        const reqJudgeMode = rawJudgeMode as MicroJudgeMode | undefined;

        const reqMicroEnabled =
          typeof body.micro_enabled === 'boolean'
            ? body.micro_enabled
            : typeof body.microEnabled === 'boolean'
              ? body.microEnabled
              : undefined;

        const reqCandidateLabel =
          typeof body.candidate_label === 'string' && body.candidate_label.trim()
            ? body.candidate_label.trim()
            : undefined;

        const existingTicket =
          typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : undefined;
        const existingCtx = existingTicket ? pcbLayout.getTicketContext(existingTicket) : null;
        if (reqCandidateLabel && (!existingTicket || !existingCtx)) {
          const reqMod =
            (typeof body.module_id === 'string' && body.module_id.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            undefined;
          const latestTicket = pcbLayout.getLatestTicketForSession(undefined, reqMod);
          sendJson(400, {
            ok: false,
            error: !existingTicket
              ? '切换 candidate_label 必须同时传入有效的 live ticket（来自 eda_pcb_inspect_selection）'
              : '切换 candidate_label 失败：传入的 ticket 已过期或不存在',
            ...(latestTicket ? { latest_ticket: latestTicket } : {}),
          });
          return;
        }

        const hasMutatingInspectParams = Boolean(
          reqCandidateLabel ||
            reqLayoutMode !== undefined ||
            reqMicroTier !== undefined ||
            reqJudgeMode !== undefined ||
            reqMicroEnabled !== undefined,
        );
        const reqModuleIdPre =
          (typeof body.module_id === 'string' && body.module_id.trim()) ||
          (typeof body.moduleId === 'string' && body.moduleId.trim()) ||
          readHeaderValue(req.headers, 'x-eda-module-id') ||
          '';
        const isTicketMutationOrGatedPreview =
          (Boolean(existingCtx && existingTicket) && hasMutatingInspectParams) ||
          (!existingCtx && Boolean(reqModuleIdPre && body.use_canvas_selection !== true));
        if (
          !enforceAgentRbac({
            allowedRoles: isTicketMutationOrGatedPreview
              ? ['pcb_layout', 'general']
              : ['pcb_layout', 'pcb_review', 'pcb_floorplan', 'general'],
            body,
            ticket: existingTicket,
            checkModuleScope: true,
            extraModuleId: existingCtx?.workOrder?.moduleId ?? (reqModuleIdPre || undefined),
            extraDispatchEpoch: existingTicket ? pcbLayout.getTicketGateContext(existingTicket)?.dispatchEpoch : undefined,
          }).ok
        ) {
          return;
        }

        let pickedId: string;
        let pickedTitle = 'JLCEDA Pro';
        let ticket: string | null = null;
        let previewBriefEvidence: unknown = [];
        let previewPersistedConstraints: unknown = null;
        let previewVirtualAnchorMove: unknown = null;
        let previewModuleAnchors: unknown = null;
        let previewWorkOrderMode = false;
        let previewModuleId: string | null = null;
        let previewDispatchEpoch: number | null = null;
        let previewWorkOrderEngine: string | null = null;
        let switchedCandidate: string | null = null;
        let reusedLiveTicket = false;
        let ctx = existingCtx;
        let review: Parameters<typeof extractReviewMetrics>[0];

        if (existingCtx && existingTicket) {
          const wantsResample =
            !reqCandidateLabel &&
            (reqLayoutMode !== undefined ||
              reqMicroTier !== undefined ||
              reqJudgeMode !== undefined ||
              reqMicroEnabled !== undefined) &&
            existingCtx.ticketKind !== 'passive_array';
          if (reqCandidateLabel) {
            const switched = pcbLayout.switchTicketMicroCandidate(existingTicket, reqCandidateLabel);
            switchedCandidate = switched.switchedTo;
            reusedLiveTicket = false;
            pickedId = existingCtx.session;
            ticket = switched.ticket;
            migrateLayoutGateTicket(existingTicket, ticket);
            ctx = pcbLayout.getTicketContext(ticket);
            review = switched.review;
          } else if (wantsResample) {
            const resampled = (await pcbLayout({
              action: 'setLayoutMode',
              ticket: existingTicket,
              layoutMode: reqLayoutMode ?? existingCtx.layoutMode ?? 'relaxed',
              ...(reqMicroEnabled !== undefined ? { microEnabled: reqMicroEnabled } : {}),
              ...(reqMicroTier ? { microTier: reqMicroTier } : {}),
              ...(reqJudgeMode ? { microJudgeMode: reqJudgeMode } : {}),
            })) as Record<string, unknown>;
            pickedId = existingCtx.session;
            ticket = typeof resampled.ticket === 'string' ? resampled.ticket : null;
            if (ticket) migrateLayoutGateTicket(existingTicket, ticket);
            ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
            review = ctx?.review ?? (resampled.review as Parameters<typeof extractReviewMetrics>[0]);
            reusedLiveTicket = false;
          } else {
            // Reuse the workbench's live ticket cleanly without retiring/invalidating it!
            pcbLayout.renewTicket(existingTicket);
            reusedLiveTicket = true;
            pickedId = existingCtx.session;
            ticket = existingTicket;
            review = existingCtx.review;
          }
          const activeCtx = ctx ?? existingCtx;
          previewVirtualAnchorMove = activeCtx.virtualAnchorMove ?? null;
          previewModuleAnchors = activeCtx.moduleAnchors ?? null;
          previewWorkOrderMode = Boolean(activeCtx.workOrder);
          previewModuleId = activeCtx.workOrder?.moduleId ?? null;
          previewDispatchEpoch = (ticket ? pcbLayout.getTicketGateContext(ticket)?.dispatchEpoch : undefined) ?? null;
          previewWorkOrderEngine = activeCtx.ticketKind === 'passive_array' ? 'passive_array' : null;
          const anchorBody = activeCtx.scene.parts.find((p) => p.ref === review.anchor.ref);
          if (activeCtx.brief) {
            const { projectBriefForAnchor } = await import('./pcb/briefStore.js');
            previewBriefEvidence = projectBriefForAnchor(
              activeCtx.brief,
              review.anchor.ref,
              review.moves.map((m) => m.ref),
              anchorBody?.pins,
            ).evidence;
          }
          previewPersistedConstraints = activeCtx.constraints
            ? {
                lockedRefs: activeCtx.constraints.locked_refs,
                protectedExits: activeCtx.constraints.protected_exits,
                priorityTargets: activeCtx.constraints.priority_targets,
              }
            : null;
        } else {
          const sessions = await listPcbGuiSessions(options.pcbCliOverride ?? bridge);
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

          // Plan A · V4 Work-Order Zero-Selection Sandbox Mode + Live Micro Default (`layoutMode: 'relaxed'`):
          // Automatically scope by locked `ModuleWorkOrder`, stage off-board anchors into `regionBox`,
          // and run the full `Micro + Micro-Judge + Rust RELAXED + ROUTE3D` closed loop by default!
          const effectiveLayoutMode: 'relaxed' | 'compact' = reqLayoutMode ?? 'relaxed';
          const microBodyParams: Record<string, unknown> = {
            layoutMode: effectiveLayoutMode,
            ...(reqMicroEnabled !== undefined ? { microEnabled: reqMicroEnabled } : {}),
            ...(reqMicroTier ? { microTier: reqMicroTier } : {}),
            ...(reqJudgeMode ? { microJudgeMode: reqJudgeMode } : {}),
          };
          const reqModuleId =
            (typeof body.module_id === 'string' && body.module_id.trim()) ||
            (typeof body.moduleId === 'string' && body.moduleId.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            '';
          const reqAnchorRef =
            (typeof body.anchor_ref === 'string' && body.anchor_ref.trim()) ||
            (typeof body.anchorRef === 'string' && body.anchorRef.trim()) ||
            undefined;
          const useCanvasSelection = body.use_canvas_selection === true;
          let preview: Record<string, unknown> | null = null;

          if (reqModuleId && !useCanvasSelection) {
            const gateIdentity = resolvePcbBoardIdentity(body);
            const sched = pcbGateRegistry.get(gateIdentity);
            const lockedOrder = sched?.getLockedMacroWorkOrder(reqModuleId) ?? null;
            if (sched && lockedOrder) {
              const effectiveCwd =
                (typeof body.cwd === 'string' && body.cwd.trim()) ||
                gateIdentity.workspacePath ||
                resolveWorkspaceForProject() ||
                options.workspaceDir;
              const fp = effectiveCwd ? readPcbFloorplan(effectiveCwd) : null;
              const floorplanAnchors = (fp?.anchors ?? [])
                .filter((a) => typeof a.ref === 'string' && Number.isFinite(a.x_mm) && Number.isFinite(a.y_mm))
                .map((a) => ({
                  ref: a.ref,
                  x_mm: a.x_mm,
                  y_mm: a.y_mm,
                  ...(typeof a.rotation_deg === 'number' && Number.isFinite(a.rotation_deg)
                    ? { rotation: a.rotation_deg }
                    : {}),
                }));
              const rawEpochHeader = readHeaderValue(req.headers, 'x-eda-dispatch-epoch');
              const reqDispatchEpoch =
                typeof body.dispatch_epoch === 'number' && Number.isInteger(body.dispatch_epoch) && body.dispatch_epoch > 0
                  ? body.dispatch_epoch
                  : typeof body.dispatchEpoch === 'number' && Number.isInteger(body.dispatchEpoch) && body.dispatchEpoch > 0
                    ? body.dispatchEpoch
                    : rawEpochHeader && /^\d+$/.test(rawEpochHeader)
                      ? Number(rawEpochHeader)
                      : undefined;
              preview = await pcbLayout.previewWithGate({
                scheduler: sched,
                identity: sched.identity,
                moduleId: reqModuleId,
                ...(reqDispatchEpoch !== undefined ? { dispatchEpoch: reqDispatchEpoch } : {}),
                body: {
                  session: picked.id,
                  compare: true,
                  discover: true,
                  ...microBodyParams,
                  ...(reqAnchorRef ? { anchorRef: reqAnchorRef } : {}),
                  ...(floorplanAnchors.length > 0 ? { floorplanAnchors } : {}),
                },
              });
              previewWorkOrderMode = true;
              previewModuleId = reqModuleId;
              const gateMeta = preview.gate as { dispatchEpoch?: number } | undefined;
              if (typeof gateMeta?.dispatchEpoch === 'number' && gateMeta.dispatchEpoch > 0) {
                previewDispatchEpoch = gateMeta.dispatchEpoch;
              }
              if (typeof preview.workOrderEngine === 'string') {
                previewWorkOrderEngine = preview.workOrderEngine;
              }
              if (preview.ok === false) {
                const diag = preview.arrayDiagnostics as { message?: string } | undefined;
                sendJson(422, {
                  ok: false,
                  work_order_mode: true,
                  module_id: reqModuleId,
                  error: diag?.message ?? `工单 ${reqModuleId} 局部排布预检未通过`,
                  ...(preview.arrayDiagnostics ? { array_diagnostics: preview.arrayDiagnostics } : {}),
                  ...(preview.passiveArrayMetrics ? { passive_array_metrics: preview.passiveArrayMetrics } : {}),
                });
                return;
              }
            }
          }

          if (!preview) {
            preview = (await pcbLayout({
              action: 'preview',
              session: picked.id,
              compare: true,
              discover: true,
              ...microBodyParams,
            })) as Record<string, unknown>;
          }

          ticket = typeof preview.ticket === 'string' ? preview.ticket : null;
          if (ticket && previewWorkOrderMode && previewModuleId) {
            migrateLayoutGateTicket(undefined, ticket);
          }
          ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
          review = ctx?.review ?? (preview.review as Parameters<typeof extractReviewMetrics>[0]);
          previewBriefEvidence = preview.briefEvidence ?? [];
          previewPersistedConstraints = preview.persistedConstraints ?? null;
          previewVirtualAnchorMove = preview.virtualAnchorMove ?? ctx?.virtualAnchorMove ?? null;
          previewModuleAnchors = preview.moduleAnchors ?? ctx?.moduleAnchors ?? null;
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
        const microJudgeReport =
          ctx?.microJudge && (!reqJudgeMode || ctx.microJudge.judge_model_id === (reqJudgeMode === 'copper' ? 'micro_judge_copper' : 'micro_judge_balanced'))
            ? ctx.microJudge
            : ticket
              ? (await pcbLayout.evaluateTicketMicroJudge(ticket, undefined, { judgeMode: reqJudgeMode }).catch(() => null))?.report ?? null
              : null;
        sendJson(200, {
          ok: true,
          reused_live_ticket: reusedLiveTicket,
          layout_mode: ctx?.layoutMode ?? (reqLayoutMode ?? 'relaxed'),
          ...(switchedCandidate ? { switched_candidate: switchedCandidate } : {}),
          ...(ctx?.microMetrics ? { micro_summary: formatMicroSummaryForApi(ctx.microMetrics) } : {}),
          ...(microJudgeReport ? { micro_judge: formatMicroJudgeForApi(microJudgeReport) } : {}),
          ...(previewWorkOrderMode
            ? {
                work_order_mode: true,
                module_id: previewModuleId,
                ...(previewDispatchEpoch !== null ? { dispatch_epoch: previewDispatchEpoch } : {}),
                ...(previewWorkOrderEngine ? { work_order_engine: previewWorkOrderEngine } : {}),
              }
            : {}),
          ...(previewVirtualAnchorMove ? { virtual_anchor_move: previewVirtualAnchorMove } : {}),
          ...(Array.isArray(previewModuleAnchors) && previewModuleAnchors.length > 0
            ? { module_anchors: previewModuleAnchors }
            : {}),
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
          ...(gnnPrior
            ? {
                gnn_prior: {
                  ...gnnPrior,
                  roles: gnnPrior.roles.map(({ role_probs: _rp, placement_prior, ...rest }) => ({
                    ...rest,
                    ...(placement_prior
                      ? {
                          placement_prior: {
                            pred_dist_mm: placement_prior.pred_dist_mm,
                            orient: placement_prior.orient,
                            chain_rank: placement_prior.chain_rank,
                            same_layer_prob: placement_prior.same_layer_prob,
                          },
                        }
                      : {}),
                  })),
                },
              }
            : {}),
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
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket: ticket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return;
        }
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
        const microJudgeAfterEdit = await pcbLayout
          .evaluateTicketMicroJudge(sim.ticket, sim.plan, {
            compareWithPlan: sim.stepBasePlan,
          })
          .catch(() => null);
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
          ...(microJudgeAfterEdit
            ? { micro_judge: formatMicroJudgeForApi(microJudgeAfterEdit.diff ?? microJudgeAfterEdit.report) }
            : {}),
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
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /已过期|不存在|失效/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
          : null;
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
        const preview = await pcbLayout.previewCopperForPlan(ticket, planOverride, choice);
        const proposed = preview.segments.filter((s) => s.status === 'proposed');
        const unsupported = preview.segments.filter((s) => s.status === 'unsupported');
        const proposedNets = [...new Set(proposed.map((s) => s.net))];
        const verificationBlocked = Boolean(
          preview.verification &&
            (!preview.verification.complete ||
              !preview.verification.spacingPass ||
              preview.verification.conflicts !== 0),
        );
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
          ...(preview.verification ? { verification: preview.verification } : {}),
          ...(preview.rescueGate ? { rescue_gate_state: preview.rescueGate.state } : {}),
          verified_clean: Boolean(preview.verifiedClean),
          note: verificationBlocked
            ? `⚠️ Rust 3D 终验未通过（complete=${preview.verification?.complete}, conflicts=${preview.verification?.conflicts ?? preview.verification?.conflictsLowerBound}），未向画布写入铜线。`
            : targetProposal
              ? '已完成该多步试排方案的 3D 实体补引线核验（已同步附加到工作台待审卡片），未向画布写入铜线。'
              : '仅做 3D 实体可核验铜线预估，未向画布写入铜线。',
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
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
          ...(preview.verification ? { verification: preview.verification } : {}),
          ...(preview.rescueGate ? { rescueGate: preview.rescueGate } : {}),
        });
        const voxelJudgePlan = planOverride ?? pcbLayout.resolveTicketPlanForChoice(ticket, choice);
        const voxelMapJudge = await pcbLayout
          .evaluateTicketMicroJudge(ticket, voxelJudgePlan)
          .catch(() => null);
        sendJson(200, {
          ok: true,
          ticket,
          proposal_id: targetProposal?.id ?? null,
          read_only: true,
          ...formatted,
          ...(voxelMapJudge ? { micro_judge: formatMicroJudgeForApi(voxelMapJudge.report) } : {}),
          tip: '结合各层 ASCII 矩阵坐标 (col, row)，调用 eda_pcb_voxel_plan 即可按格挪动器件、为未连通网络涂走线走廊 (corridor) 或指定全层可打孔点 (v -> via)。',
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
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
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket: ticket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return;
        }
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
        let voxelMicroJudge: ReturnType<typeof formatMicroJudgeForApi> | null = null;
        let ranPartEdit = false;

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
            ranPartEdit = true;
            const sim = await pcbLayout.simulateTicketEdit(ticket, edit, undefined, basePlanOverride);
            nextPlan = sim.plan;
            pendingCollisions = sim.pendingCollisions;
            readyToAdopt = sim.readyToAdopt;
            const judgeRes = await pcbLayout
              .evaluateTicketMicroJudge(ticket, sim.plan, {
                compareWithPlan: basePlanOverride ?? ctx.plan,
              })
              .catch(() => null);
            if (judgeRes) {
              voxelMicroJudge = formatMicroJudgeForApi(judgeRes.diff ?? judgeRes.report);
            }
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

        // Audit collisions whenever an existing `proposal_id` plan is carried forward without a new `simulateTicketEdit`
        if (!ranPartEdit && nextPlan) {
          pendingCollisions = pcbLayout.auditProposalPlan(ticket, nextPlan);
          readyToAdopt = pendingCollisions.length === 0;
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
              ...(afterPreview.verification ? { verification: afterPreview.verification } : {}),
              ...(afterPreview.rescueGate ? { rescueGate: afterPreview.rescueGate } : {}),
            })
          : null;
        const afterVerificationBlocked = Boolean(
          afterPreview.verification &&
            (!afterPreview.verification.complete ||
              !afterPreview.verification.spacingPass ||
              afterPreview.verification.conflicts !== 0),
        );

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
          verified_clean: Boolean(afterPreview.verifiedClean),
          ...(voxelMicroJudge ? { micro_judge: voxelMicroJudge } : {}),
          ...(formatted ?? {}),
          note:
            pendingCollisions.length > 0
              ? `已完成 3D 网格规划更新（尚有 ${pendingCollisions.length} 处临时重叠，请继续按网格挪开冲突邻件清零碰撞）。`
              : afterVerificationBlocked
                ? `⚠️ 已完成 3D 网格重算（连通 ${proposed.length} 段，${afterPreview.vias.length} 过孔），但 Rust 终验未通过（complete=${afterPreview.verification?.complete}, conflicts=${afterPreview.verification?.conflicts ?? afterPreview.verification?.conflictsLowerBound}），请根据 rescue_gate/hotspots 调整后再采纳。`
                : unresolved.length === 0
                  ? `✅ 3D 网格规划已生效且全部 ${proposed.length} 段铜线（${afterPreview.vias.length} 过孔）已通过终验 0 冲突连通！工作台「3. 走线」已同步使用本次三维走廊规划。`
                  : `已完成 3D 网格重算：连通 ${proposed.length} 段（${afterPreview.vias.length} 过孔），仍有 ${unresolved.length} 处未连通（已在矩阵标 !），可继续涂 corridor 或在 v 格点放 via 引导。`,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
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
        const inspected = inspectPcbConstraintsFile(cwd);
        sendJson(200, {
          ok: true,
          cwd,
          constraints: inspected.constraints,
          ...(inspected.parseError ? { parse_error: inspected.parseError } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/constraints' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd（且当前未检测到活动工程）' });
          return;
        }
        const action = typeof body.action === 'string' ? body.action : 'read';
        if (action === 'read') {
          const inspected = inspectPcbConstraintsFile(cwd);
          sendJson(200, {
            ok: true,
            cwd,
            constraints: inspected.constraints,
            ...(inspected.parseError ? { parse_error: inspected.parseError } : {}),
          });
          return;
        }
        if (action === 'upsert') {
          const authCheck = agentIdentityRegistry.resolveRequestIdentity(req.headers);
          const isHumanCaller = authCheck.ok && authCheck.authMode === 'human_ui';
          const existing = readPcbConstraintsStrict(cwd);
          if (!isHumanCaller && Array.isArray(body.locked_refs) && body.locked_refs.length > 0) {
            const humanLocked = new Set(
              (existing?.locked_refs ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.toUpperCase()),
            );
            const conflict = (body.locked_refs as Array<{ ref?: string }>).find(
              (item) => typeof item?.ref === 'string' && humanLocked.has(item.ref.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_lock_protected',
                error: `权限拦截：器件 ${conflict.ref} 由人工锁定 (source=human)，Agent 禁止覆盖或修改`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.net_rules) && body.net_rules.length > 0) {
            const humanNetRules = new Set(
              (existing?.net_rules ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.net.trim().toUpperCase()),
            );
            const conflict = (body.net_rules as Array<{ net?: string }>).find(
              (item) => typeof item?.net === 'string' && humanNetRules.has(item.net.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_net_rule_protected',
                error: `权限拦截：网络规则 ${conflict.net} 由人工设定 (source=human)，Agent 禁止覆盖或修改`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.assembly_clearances) && body.assembly_clearances.length > 0) {
            const humanAsm = new Set(
              (existing?.assembly_clearances ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.assembly_clearances as Array<{ ref?: string }>).find(
              (item) => typeof item?.ref === 'string' && humanAsm.has(item.ref.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：器件 ${conflict.ref} 的装配留空由人工设定 (source=human)，Agent 禁止覆盖或修改`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.protected_exits) && body.protected_exits.length > 0) {
            const humanExits = new Set(
              (existing?.protected_exits ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}::${x.net.trim().toUpperCase()}`),
            );
            const conflict = (body.protected_exits as Array<{ ref?: string; pin?: string; net?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                typeof item?.net === 'string' &&
                humanExits.has(`${item.ref.trim().toUpperCase()}::${item.pin}::${item.net.trim().toUpperCase()}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：受保护出口 ${conflict.ref}.${conflict.pin} (${conflict.net}) 由人工设定 (source=human)，Agent 禁止覆盖`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.priority_targets) && body.priority_targets.length > 0) {
            const humanPrio = new Set(
              (existing?.priority_targets ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.priority_targets as Array<{ ref?: string }>).find(
              (item) => typeof item?.ref === 'string' && humanPrio.has(item.ref.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：优先近脚约束 ${conflict.ref} 由人工设定 (source=human)，Agent 禁止覆盖`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.pin_name_overrides) && body.pin_name_overrides.length > 0) {
            const humanPins = new Set(
              (existing?.pin_name_overrides ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}`),
            );
            const conflict = (body.pin_name_overrides as Array<{ ref?: string; pin?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                humanPins.has(`${item.ref.trim().toUpperCase()}::${item.pin}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：脚名覆写 ${conflict.ref}.${conflict.pin} 由人工设定 (source=human)，Agent 禁止覆盖`,
              });
              return;
            }
          }
          // Non-human callers never forge `source: 'human'` on non-lock entries (preserves UI-human authority
          // AND prevents an Agent from locking itself out when the user asks to revise a clearance in chat!).
          const sanitizeAgentSource = <T extends { source?: string }>(items: T[], fallback: string): T[] =>
            isHumanCaller
              ? items
              : items.map((item) => ({
                  ...item,
                  source: !item?.source || item.source === 'human' ? fallback : item.source,
                }));
          const patch: PcbConstraintsPatch = {
            ...(body.assembly_sides === 'single_top' || body.assembly_sides === 'double_sided'
              ? { assembly_sides: body.assembly_sides }
              : {}),
            ...(typeof body.default_via_hole_mm === 'number' && Number.isFinite(body.default_via_hole_mm)
              ? { default_via_hole_mm: body.default_via_hole_mm }
              : {}),
            ...(typeof body.default_via_diameter_mm === 'number' && Number.isFinite(body.default_via_diameter_mm)
              ? { default_via_diameter_mm: body.default_via_diameter_mm }
              : {}),
            ...(Array.isArray(body.locked_refs)
              ? { locked_refs: sanitizeAgentSource(body.locked_refs, 'agent') as PcbConstraintsPatch['locked_refs'] }
              : {}),
            ...(Array.isArray(body.assembly_clearances)
              ? {
                  assembly_clearances: sanitizeAgentSource(
                    body.assembly_clearances,
                    'agent',
                  ) as PcbConstraintsPatch['assembly_clearances'],
                }
              : {}),
            ...(Array.isArray(body.protected_exits)
              ? {
                  protected_exits: sanitizeAgentSource(
                    body.protected_exits,
                    'agent',
                  ) as PcbConstraintsPatch['protected_exits'],
                }
              : {}),
            ...(Array.isArray(body.priority_targets)
              ? {
                  priority_targets: sanitizeAgentSource(
                    body.priority_targets,
                    'agent',
                  ) as PcbConstraintsPatch['priority_targets'],
                }
              : {}),
            ...(Array.isArray(body.pin_name_overrides)
              ? {
                  pin_name_overrides: sanitizeAgentSource(
                    body.pin_name_overrides,
                    'brief',
                  ) as PcbConstraintsPatch['pin_name_overrides'],
                }
              : {}),
            ...(Array.isArray(body.net_rules)
              ? { net_rules: sanitizeAgentSource(body.net_rules, 'agent') as PcbConstraintsPatch['net_rules'] }
              : {}),
          };
          const saved = upsertPcbConstraints(cwd, patch);
          sendJson(200, { ok: true, cwd, path: saved.path, constraints: saved.constraints });
          return;
        }
        if (action === 'remove') {
          const authCheck = agentIdentityRegistry.resolveRequestIdentity(req.headers);
          const isHumanCaller = authCheck.ok && authCheck.authMode === 'human_ui';
          const existing = readPcbConstraintsStrict(cwd);
          if (!isHumanCaller && Array.isArray(body.locked_refs) && body.locked_refs.length > 0) {
            const humanLocked = new Set(
              (existing?.locked_refs ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.toUpperCase()),
            );
            const conflict = (body.locked_refs as unknown[]).find(
              (r) => typeof r === 'string' && humanLocked.has(r.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_lock_protected',
                error: `权限拦截：器件 ${String(conflict)} 由人工锁定 (source=human)，Agent 禁止解锁删除`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.net_rules) && body.net_rules.length > 0) {
            const humanNetRules = new Set(
              (existing?.net_rules ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.net.trim().toUpperCase()),
            );
            const conflict = (body.net_rules as unknown[]).find(
              (n) => typeof n === 'string' && humanNetRules.has(n.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_net_rule_protected',
                error: `权限拦截：网络规则 ${String(conflict)} 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.assembly_clearances) && body.assembly_clearances.length > 0) {
            const humanAsm = new Set(
              (existing?.assembly_clearances ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.assembly_clearances as unknown[]).find(
              (r) => typeof r === 'string' && humanAsm.has(r.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：器件 ${String(conflict)} 的装配留空由人工设定 (source=human)，Agent 禁止删除`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.protected_exits) && body.protected_exits.length > 0) {
            const humanExits = new Set(
              (existing?.protected_exits ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}::${x.net.trim().toUpperCase()}`),
            );
            const conflict = (body.protected_exits as Array<{ ref?: string; pin?: string; net?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                typeof item?.net === 'string' &&
                humanExits.has(`${item.ref.trim().toUpperCase()}::${item.pin}::${item.net.trim().toUpperCase()}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：受保护出口 ${conflict.ref}.${conflict.pin} (${conflict.net}) 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.priority_targets) && body.priority_targets.length > 0) {
            const humanPrio = new Set(
              (existing?.priority_targets ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.priority_targets as unknown[]).find(
              (r) => typeof r === 'string' && humanPrio.has(r.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：优先近脚约束 ${String(conflict)} 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return;
            }
          }
          if (!isHumanCaller && Array.isArray(body.pin_name_overrides) && body.pin_name_overrides.length > 0) {
            const humanPins = new Set(
              (existing?.pin_name_overrides ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}`),
            );
            const conflict = (body.pin_name_overrides as Array<{ ref?: string; pin?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                humanPins.has(`${item.ref.trim().toUpperCase()}::${item.pin}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：脚名覆写 ${conflict.ref}.${conflict.pin} 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return;
            }
          }
          const removal: PcbConstraintsRemoval = {
            ...(body.default_via === true ? { default_via: true } : {}),
            ...(Array.isArray(body.locked_refs) ? { locked_refs: body.locked_refs } : {}),
            ...(Array.isArray(body.assembly_clearances) ? { assembly_clearances: body.assembly_clearances } : {}),
            ...(Array.isArray(body.protected_exits) ? { protected_exits: body.protected_exits } : {}),
            ...(Array.isArray(body.priority_targets) ? { priority_targets: body.priority_targets } : {}),
            ...(Array.isArray(body.pin_name_overrides) ? { pin_name_overrides: body.pin_name_overrides } : {}),
            ...(Array.isArray(body.net_rules) ? { net_rules: body.net_rules } : {}),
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
        const initialTicket = typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : '';
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket: initialTicket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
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
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket,
            extraModuleId: moduleId,
            checkModuleScope: true,
          }).ok
        ) {
          return;
        }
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
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        const brief = readPcbBrief(cwd);
        if (!brief) {
          sendJson(400, { ok: false, error: '尚未生成 .eda-agent/pcb-brief.yaml，请先运行 S4 交接建档 (audit / pcb_handoff)' });
          return;
        }
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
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
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        const brief = cwd ? readPcbBrief(cwd) : null;
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
            scene = snap.scene;
          } catch {
            /* offline floorplan preview is fine without live PCB */
          }
        }
        let payload =
          typeof body.floorplan_yaml === 'string'
            ? (await import('yaml')).parse(body.floorplan_yaml)
            : body.floorplan;
        if (!payload && body.use_latest_draft === true) {
          const cached = cwd
            ? getCachedLatestMacroDraft(cwd, {
                projectUuid: scene?.target?.project,
                pcbUuid: scene?.target?.pcb,
              })
            : null;
          if (!cached?.suggestedFloorplan) {
            sendJson(400, {
              ok: false,
              error: '当前板卡暂无有效可复用的宏观草案缓存（或板框已变更），请先调用 eda_pcb_floorplan_draft 或显式传入 floorplan 对象',
            });
            return;
          }
          payload = {
            ...cached.suggestedFloorplan,
            ...(typeof body.notes === 'string' && body.notes.trim() ? { notes: body.notes.trim() } : {}),
          };
        }
        const preview = previewFloorplanPlacement(payload, brief, scene);
        sendJson(200, { ok: true, ...preview });
      } catch (e) {
        const zodIssues =
          e && typeof e === 'object' && Array.isArray((e as { issues?: unknown[] }).issues)
            ? ((e as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues)
            : null;
        if (zodIssues) {
          const lines = zodIssues.slice(0, 12).map((iss) => {
            const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
            return `${p}: ${iss.message ?? 'invalid'}`;
          });
          sendJson(400, {
            ok: false,
            error: `PcbFloorplanSchema 校验失败（共 ${zodIssues.length} 项）：${lines.join('；')}`,
            expected_schema:
              "顶层字段：{ schema_version:'pcb-floorplan/v1', board_outline_mm?:{width,height,min_x?,min_y?,max_x?,max_y?}, power_tree:[{rail,from_ref,to_refs[],max_current_ma?,note?}], zones:[{module_id,label,x_mm,y_mm,width_mm,height_mm,layer?:'top'|'bottom'|'both',keepout_note?}], anchors:[{ref,module_id,x_mm,y_mm,rotation_deg?,layer?:'top'|'bottom',fixed?,rationale?}], inter_module_flows:[{from_module,to_module,nets[],signal_class?,preferred_corridor?,note?}], notes? }。推荐直接传结构化 JSON 对象参数 `floorplan`。",
          });
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          sendJson(400, {
            ok: false,
            error: `${msg}（提示：若为 YAML 缩进/语法错误，推荐改传结构化 JSON 对象参数 \`floorplan\`）`,
          });
        }
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/floorplan/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        let liveScene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
            liveScene = snap.scene;
          } catch {
            /* offline save allowed when EDA is not connected */
          }
        }
        let payload =
          typeof body.floorplan_yaml === 'string'
            ? (await import('yaml')).parse(body.floorplan_yaml)
            : body.floorplan;
        if (!payload && body.use_latest_draft === true) {
          const cached = cwd
            ? getCachedLatestMacroDraft(cwd, {
                projectUuid: liveScene?.target?.project,
                pcbUuid: liveScene?.target?.pcb,
              })
            : null;
          if (!cached?.suggestedFloorplan) {
            sendJson(400, {
              ok: false,
              error: '当前板卡暂无有效可复用的宏观草案缓存（或板框已变更），请先调用 eda_pcb_floorplan_draft 或显式传入 floorplan 对象',
            });
            return;
          }
          payload = {
            ...cached.suggestedFloorplan,
            ...(typeof body.notes === 'string' && body.notes.trim() ? { notes: body.notes.trim() } : {}),
          };
        }
        const brief = readPcbBrief(cwd);
        const check = previewFloorplanPlacement(payload, brief, liveScene);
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
        const zodIssues =
          e && typeof e === 'object' && Array.isArray((e as { issues?: unknown[] }).issues)
            ? ((e as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues)
            : null;
        if (zodIssues) {
          const lines = zodIssues.slice(0, 12).map((iss) => {
            const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
            return `${p}: ${iss.message ?? 'invalid'}`;
          });
          sendJson(400, {
            ok: false,
            error: `PcbFloorplanSchema 校验失败（共 ${zodIssues.length} 项）：${lines.join('；')}`,
            expected_schema:
              "顶层字段：{ schema_version:'pcb-floorplan/v1', board_outline_mm?:{width,height,min_x?,min_y?,max_x?,max_y?}, power_tree:[{rail,from_ref,to_refs[],max_current_ma?,note?}], zones:[{module_id,label,x_mm,y_mm,width_mm,height_mm,layer?:'top'|'bottom'|'both',keepout_note?}], anchors:[{ref,module_id,x_mm,y_mm,rotation_deg?,layer?:'top'|'bottom',fixed?,rationale?}], inter_module_flows:[{from_module,to_module,nets[],signal_class?,preferred_corridor?,note?}], notes? }。推荐直接传结构化 JSON 对象参数 `floorplan`。",
          });
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          sendJson(400, {
            ok: false,
            error: `${msg}（提示：若为 YAML 缩进/语法错误，推荐改传结构化 JSON 对象参数 \`floorplan\`）`,
          });
        }
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/board-outline' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return;
        }
        const shapeRaw =
          body.shape === undefined || body.shape === null || body.shape === ''
            ? 'rounded_rect'
            : typeof body.shape === 'string'
              ? body.shape.trim().toLowerCase()
              : '__invalid__';
        if (shapeRaw !== 'rect' && shapeRaw !== 'rounded_rect' && shapeRaw !== 'chamfered_rect') {
          sendJson(400, {
            ok: false,
            error: `不支持的板框形态 shape="${String(body.shape)}"；仅支持 rect / rounded_rect / chamfered_rect（异形板框请由用户在嘉立创 EDA 中自行绘制/导入）`,
          });
          return;
        }
        const shape: BoardOutlineShape = shapeRaw;
        const widthMm = Number(body.width_mm ?? body.widthMm);
        const heightMm = Number(body.height_mm ?? body.heightMm);
        if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm) || widthMm < 10 || heightMm < 10 || widthMm > 600 || heightMm > 600) {
          sendJson(400, { ok: false, error: '请提供合法板框尺寸 width_mm / height_mm（范围 10~600 mm）' });
          return;
        }
        const cornerRaw = body.corner_mm ?? body.cornerMm ?? body.corner_radius_mm ?? body.chamfer_mm;
        const cornerMm = cornerRaw !== undefined ? Number(cornerRaw) : undefined;
        if (cornerMm !== undefined && (!Number.isFinite(cornerMm) || cornerMm < 0)) {
          sendJson(400, { ok: false, error: 'corner_mm 必须为非负有限数值' });
          return;
        }
        const originXRaw = body.origin_x_mm ?? body.originXMm;
        const originYRaw = body.origin_y_mm ?? body.originYMm;
        const lineWidthRaw = body.line_width_mm ?? body.lineWidthMm;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const replaceExisting = body.replace_existing === true || body.replaceExisting === true;
        const result = await applyPcbBoardOutline(
          options.pcbCliOverride ?? bridge,
          (fn) =>
            withCanvasLock(fn, {
              operation: 'set_board_outline',
              acquireTimeoutMs: 15_000,
              isCancelled: isClientDisconnected,
            }),
          {
            shape,
            widthMm,
            heightMm,
            ...(originXRaw !== undefined && Number.isFinite(Number(originXRaw)) ? { originXMm: Number(originXRaw) } : {}),
            ...(originYRaw !== undefined && Number.isFinite(Number(originYRaw)) ? { originYMm: Number(originYRaw) } : {}),
            ...(cornerMm !== undefined && Number.isFinite(cornerMm) ? { cornerMm } : {}),
            ...(lineWidthRaw !== undefined && Number.isFinite(Number(lineWidthRaw)) ? { lineWidthMm: Number(lineWidthRaw) } : {}),
            replaceExisting,
            preferredSession: requestedSession,
          },
        );
        if (result.ok === false) {
          sendJson(409, result);
          return;
        }
        // Invalidate cached Macro drafts & (on replacement) stale tickets/verified workOrders for this board!
        const outlineCwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        const resultTarget =
          result.target && typeof result.target === 'object'
            ? (result.target as { project?: string; pcb?: string })
            : undefined;
        const targetPcbUuid = typeof resultTarget?.pcb === 'string' ? resultTarget.pcb : undefined;
        const targetProjUuid = typeof resultTarget?.project === 'string' ? resultTarget.project : undefined;
        if (outlineCwd) {
          invalidateCachedMacroDraft(outlineCwd, targetPcbUuid);
        }
        if (replaceExisting && targetPcbUuid) {
          invalidateTicketsForBoard(targetPcbUuid);
          if (outlineCwd) {
            const existingGate = pcbGateRegistry.get({
              workspacePath: outlineCwd,
              projectUuid: targetProjUuid,
              pcbUuid: targetPcbUuid,
            });
            if (existingGate && result.stamp) {
              const nextRev = `outline-${String(result.stamp).slice(0, 12)}`;
              existingGate.setBoardRevision(nextRev, { invalidateOnChange: true });
            }
          }
        }
        sendJson(200, result);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        if (/time[ -]?out|timed out|超时/i.test(msg)) {
          sendJson(504, {
            ok: false,
            code: 'WRITE_UNCONFIRMED',
            commit_state: 'UNCONFIRMED',
            error: `${msg}（板框写入可能已落盘；重调同尺寸参数将触发几何幂等返回 COMMITTED，或先调 cli.board_outline_read 回读）`,
          });
          return;
        }
        sendJson(400, { ok: false, error: msg });
      }
      return;
    }

    // -----------------------------------------------------------------------
    // Block-First Level 3 & Library 5 Executable Tool RAG Endpoints
    // -----------------------------------------------------------------------
    // Always pin PCB artifacts (.eda-agent/pcb-blocks, pcb-staged, pcb-brief.yaml) to the
    // authoritative project/workspace root (active EasyEDA project -> cryptographically signed
    // session identity cwd -> trusted human_ui cwd -> daemon workspaceDir), never caller-spoofed paths.
    const resolveTrustedPcbCwd = (
      body: Record<string, unknown>,
      resolved?: { authMode?: string; identity?: { cwd?: string } | null },
    ): string | undefined => {
      const boundProjectWs = resolveWorkspaceForProject();
      if (boundProjectWs) return path.resolve(boundProjectWs);
      const signedCwd = resolved?.identity?.cwd?.trim();
      if (signedCwd) return path.resolve(signedCwd);
      if (resolved?.authMode === 'human_ui' && typeof body.cwd === 'string' && body.cwd.trim()) {
        return path.resolve(body.cwd.trim());
      }
      if (options.workspaceDir) return path.resolve(options.workspaceDir);
      return undefined;
    };

    if (urlPath === '/api/eda/pcb/blocks/build' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_floorplan', 'pcb_layout', 'general'],
          body,
          checkModuleScope: body.action !== 'list' && !(body.action === 'delete' && body.clear_all === true),
        });
        if (!rbac.ok) {
          return;
        }
        const callerRole = rbac.resolved.identity?.role;
        const boundModuleId = rbac.resolved.identity?.moduleId?.trim() || undefined;
        if (callerRole === 'pcb_layout' && body.pinned_world_pos_mm !== undefined && body.pinned_world_pos_mm !== null) {
          sendJson(403, {
            ok: false,
            code: 'role_forbidden_field',
            error: '权限拦截：pcb_layout 仅限局部沙箱收敛，禁止设置整板 pinned_world_pos_mm 绝对坐标',
          });
          return;
        }
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        if (body.action === 'list') {
          sendJson(200, { ok: true, blocks: blockFirst.listBlocks(cwd) });
          return;
        }
        if (body.action === 'delete') {
          if (callerRole === 'pcb_layout' && body.clear_all === true) {
            sendJson(403, {
              ok: false,
              code: 'role_forbidden_action',
              error: '权限拦截：pcb_layout 禁止 clear_all 清空全工程拼块缓存，仅可删除自身绑定模块',
            });
            return;
          }
          const del = blockFirst.deleteBlocks({
            workspaceDir: cwd,
            block_id:
              typeof body.block_id === 'string'
                ? body.block_id
                : typeof body.blockId === 'string'
                  ? body.blockId
                  : undefined,
            block_ids: Array.isArray(body.block_ids) ? (body.block_ids as string[]) : undefined,
            clear_all: body.clear_all === true,
            allowedModuleId: callerRole === 'pcb_layout' ? boundModuleId : undefined,
          });
          sendJson(200, del);
          return;
        }
        const blockId =
          typeof body.block_id === 'string' && body.block_id.trim()
            ? body.block_id.trim()
            : typeof body.blockId === 'string' && body.blockId.trim()
              ? body.blockId.trim()
              : callerRole === 'pcb_layout' && boundModuleId
                ? boundModuleId
                : '';
        if (!blockId) {
          sendJson(400, { ok: false, error: '缺少 block_id 参数（或传 action="list" 查询已有拼块）' });
          return;
        }
        const hasEdgePref = Object.prototype.hasOwnProperty.call(body, 'edge_preference');
        const edgeRaw = typeof body.edge_preference === 'string' ? body.edge_preference.trim().toUpperCase() : '';
        const edgePref: CardinalSide | null | undefined = !hasEdgePref
          ? undefined
          : edgeRaw === 'N' || edgeRaw === 'S' || edgeRaw === 'E' || edgeRaw === 'W'
            ? (edgeRaw as CardinalSide)
            : null;
        let pinnedWorldPosMm: ModuleBlock['pinnedWorldPosMm'] = undefined;
        if (body.pinned_world_pos_mm !== undefined && body.pinned_world_pos_mm !== null) {
          if (typeof body.pinned_world_pos_mm !== 'object' || Array.isArray(body.pinned_world_pos_mm)) {
            sendJson(400, { ok: false, error: 'pinned_world_pos_mm 必须为对象 { xMm, yMm, rotationDeg? }' });
            return;
          }
          const po = body.pinned_world_pos_mm as Record<string, unknown>;
          const xMm = Number(po.xMm ?? po.x_mm);
          const yMm = Number(po.yMm ?? po.y_mm);
          const rotRaw = po.rotationDeg ?? po.rotation_deg;
          if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) {
            sendJson(400, { ok: false, error: 'pinned_world_pos_mm 缺少有限数值 xMm / yMm' });
            return;
          }
          let rotDeg: 0 | 90 | 180 | 270 | undefined;
          if (rotRaw !== undefined) {
            const rn = Number(rotRaw);
            if (rn !== 0 && rn !== 90 && rn !== 180 && rn !== 270) {
              sendJson(400, { ok: false, error: 'pinned_world_pos_mm.rotationDeg 仅支持 0 / 90 / 180 / 270' });
              return;
            }
            rotDeg = rn;
          }
          pinnedWorldPosMm = { xMm, yMm, ...(rotDeg !== undefined ? { rotationDeg: rotDeg } : {}) };
        }
        const nudges = Array.isArray(body.nudges)
          ? (body.nudges as Array<Record<string, unknown>>)
              .filter((n) => n && typeof n === 'object' && typeof n.ref === 'string' && n.ref.trim())
              .map((n) => ({
                ref: String(n.ref).trim(),
                ...(typeof (n.dxMm ?? n.dx_mm) === 'number' && Number.isFinite(Number(n.dxMm ?? n.dx_mm))
                  ? { dxMm: Number(n.dxMm ?? n.dx_mm) }
                  : {}),
                ...(typeof (n.dyMm ?? n.dy_mm) === 'number' && Number.isFinite(Number(n.dyMm ?? n.dy_mm))
                  ? { dyMm: Number(n.dyMm ?? n.dy_mm) }
                  : {}),
                ...(typeof (n.xMm ?? n.x_mm) === 'number' && Number.isFinite(Number(n.xMm ?? n.x_mm))
                  ? { xMm: Number(n.xMm ?? n.x_mm) }
                  : {}),
                ...(typeof (n.yMm ?? n.y_mm) === 'number' && Number.isFinite(Number(n.yMm ?? n.y_mm))
                  ? { yMm: Number(n.yMm ?? n.y_mm) }
                  : {}),
                ...(typeof (n.rotateDeg ?? n.rotate_deg) === 'number' &&
                Number.isFinite(Number(n.rotateDeg ?? n.rotate_deg))
                  ? { rotateDeg: Number(n.rotateDeg ?? n.rotate_deg) }
                  : {}),
                ...(typeof (n.rotationDeg ?? n.rotation_deg) === 'number' &&
                Number.isFinite(Number(n.rotationDeg ?? n.rotation_deg))
                  ? { rotationDeg: Number(n.rotationDeg ?? n.rotation_deg) }
                  : {}),
                ...(n.layer === 1 || n.layer === 2 ? { layer: n.layer as 1 | 2 } : {}),
              }))
          : undefined;
        const result = await blockFirst.buildBlock({
          block_id: blockId,
          refs: Array.isArray(body.refs) ? (body.refs as string[]) : undefined,
          strategy: typeof body.strategy === 'string' ? body.strategy : undefined,
          script: typeof body.script === 'string' ? body.script : undefined,
          nudges: nudges?.length ? nudges : undefined,
          select_variant: typeof body.select_variant === 'string' ? body.select_variant.trim() : undefined,
          auto_polish: typeof body.auto_polish === 'boolean' ? body.auto_polish : undefined,
          allow_bottom_flip: typeof body.allow_bottom_flip === 'boolean' ? body.allow_bottom_flip : undefined,
          default_layer: body.default_layer === 1 || body.default_layer === 2 ? (body.default_layer as 1 | 2) : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          anchor_ref: typeof body.anchor_ref === 'string' ? body.anchor_ref : undefined,
          edge_preference: edgePref,
          domain: typeof body.domain === 'string' ? (body.domain as ModuleBlock['domain']) : undefined,
          heat_weight: typeof body.heat_weight === 'number' && Number.isFinite(body.heat_weight) ? body.heat_weight : undefined,
          pinned_world_pos_mm: pinnedWorldPosMm,
          neighbor_block_ids: Array.isArray(body.neighbor_block_ids)
            ? (body.neighbor_block_ids as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : undefined,
          params:
            body.params && typeof body.params === 'object' && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : undefined,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(200, result);
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/blocks/pack' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const wantsApply = body.apply === true;
        const rbac = enforceAgentRbac({
          allowedRoles: wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return;
        }
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        let virtualBoardMm: BlockMacroPackOptions['virtualBoardMm'];
        if (body.virtual_board_mm !== undefined && body.virtual_board_mm !== null) {
          if (typeof body.virtual_board_mm !== 'object' || Array.isArray(body.virtual_board_mm)) {
            sendJson(400, { ok: false, error: 'virtual_board_mm 必须为对象 { width, height, originX?, originY? }' });
            return;
          }
          const vb = body.virtual_board_mm as Record<string, unknown>;
          const width = Number(vb.width);
          const height = Number(vb.height);
          if (!Number.isFinite(width) || !Number.isFinite(height) || width < 10 || height < 10) {
            sendJson(400, { ok: false, error: 'virtual_board_mm width/height 必须为 >= 10 mm 的有限数' });
            return;
          }
          const ox = vb.originX !== undefined ? Number(vb.originX) : undefined;
          const oy = vb.originY !== undefined ? Number(vb.originY) : undefined;
          virtualBoardMm = {
            width,
            height,
            ...(ox !== undefined && Number.isFinite(ox) ? { originX: ox } : {}),
            ...(oy !== undefined && Number.isFinite(oy) ? { originY: oy } : {}),
          };
        }
        let seedOriginsMm: BlockMacroPackOptions['seedOriginsMm'];
        if (body.seed_origins_mm !== undefined && body.seed_origins_mm !== null) {
          if (typeof body.seed_origins_mm !== 'object' || Array.isArray(body.seed_origins_mm)) {
            sendJson(400, { ok: false, error: 'seed_origins_mm 必须为 { [blockId]: { xMm, yMm } } 映射' });
            return;
          }
          seedOriginsMm = {};
          for (const [bk, val] of Object.entries(body.seed_origins_mm as Record<string, unknown>)) {
            if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
            const rec = val as Record<string, unknown>;
            const xMm = Number(rec.xMm ?? rec.x_mm);
            const yMm = Number(rec.yMm ?? rec.y_mm);
            if (Number.isFinite(xMm) && Number.isFinite(yMm)) {
              seedOriginsMm[bk] = { xMm, yMm };
            }
          }
        }
        let seedRotationsDeg: BlockMacroPackOptions['seedRotationsDeg'];
        if (body.seed_rotations_deg !== undefined && body.seed_rotations_deg !== null) {
          if (typeof body.seed_rotations_deg !== 'object' || Array.isArray(body.seed_rotations_deg)) {
            sendJson(400, { ok: false, error: 'seed_rotations_deg 必须为 { [blockId]: 0|90|180|270 } 映射' });
            return;
          }
          seedRotationsDeg = {};
          for (const [bk, val] of Object.entries(body.seed_rotations_deg as Record<string, unknown>)) {
            const deg = ((Math.round(Number(val) / 90) * 90) % 360 + 360) % 360;
            if (deg === 0 || deg === 90 || deg === 180 || deg === 270) {
              seedRotationsDeg[bk] = deg;
            }
          }
        }
        const opts: BlockMacroPackOptions = {
          ...(typeof body.inter_block_gap_mm === 'number' && Number.isFinite(body.inter_block_gap_mm)
            ? { interBlockGapMm: body.inter_block_gap_mm }
            : {}),
          ...(typeof body.edge_clearance_mm === 'number' && Number.isFinite(body.edge_clearance_mm)
            ? { edgeClearanceMm: body.edge_clearance_mm }
            : {}),
          ...(typeof body.allow_rotation === 'boolean' ? { allowRotation: body.allow_rotation } : {}),
          ...(typeof body.allow_variant_switch === 'boolean' ? { allowVariantSwitch: body.allow_variant_switch } : {}),
          ...(typeof body.legalize_only === 'boolean' ? { legalizeOnly: body.legalize_only } : {}),
          ...(typeof body.include_local_copper === 'boolean' ? { includeLocalCopper: body.include_local_copper } : {}),
          ...(typeof body.use_macro_prior === 'boolean' ? { useMacroPrior: body.use_macro_prior } : {}),
          ...(body.style === 'auto' || body.style === 'macro_prior' || body.style === 'compact_flow'
            ? { style: body.style }
            : {}),
          ...(virtualBoardMm ? { virtualBoardMm } : {}),
          ...(seedOriginsMm ? { seedOriginsMm } : {}),
          ...(seedRotationsDeg ? { seedRotationsDeg } : {}),
          ...(Array.isArray(body.pinned_block_ids)
            ? {
                pinnedBlockIds: (body.pinned_block_ids as unknown[])
                  .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                  .map((x) => x.trim()),
              }
            : {}),
          ...(typeof body.steps === 'number' && Number.isFinite(body.steps) ? { steps: body.steps } : {}),
        };
        const zoomRegionMm =
          body.zoom_region_mm && typeof body.zoom_region_mm === 'object' && !Array.isArray(body.zoom_region_mm)
            ? (() => {
                const z = body.zoom_region_mm as Record<string, unknown>;
                const minXMm = Number(z.minXMm ?? z.min_x_mm);
                const minYMm = Number(z.minYMm ?? z.min_y_mm);
                const maxXMm = Number(z.maxXMm ?? z.max_x_mm);
                const maxYMm = Number(z.maxYMm ?? z.max_y_mm);
                return Number.isFinite(minXMm) && Number.isFinite(minYMm) && Number.isFinite(maxXMm) && Number.isFinite(maxYMm)
                  ? { minXMm, minYMm, maxXMm, maxYMm }
                  : undefined;
              })()
            : undefined;
        const result = await blockFirst.packBlocks({
          block_ids: Array.isArray(body.block_ids) ? (body.block_ids as string[]) : undefined,
          options: opts,
          ...(zoomRegionMm ? { zoom_region_mm: zoomRegionMm } : {}),
          ...(typeof body.include_local_copper_visual === 'boolean'
            ? { include_local_copper_visual: body.include_local_copper_visual }
            : {}),
          apply: wantsApply,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(200, {
          ok: result.ok,
          applied: result.applied ?? false,
          ...(result.staged_id ? { staged_id: result.staged_id } : {}),
          ...(result.checkpoint_id ? { checkpoint_id: result.checkpoint_id } : {}),
          diagnostics: result.diagnostics,
          metrics: result.packed.metrics,
          ...(result.packed.macroPrior ? { macro_prior: result.packed.macroPrior } : {}),
          ...(body.include_ascii === true ? { ascii_map: result.packed.asciiMap, legend: result.packed.legend } : {}),
          ...(result.preview_png_base64 ? { preview_png_base64: result.preview_png_base64 } : {}),
          ...(result.visual_legend ? { visual_legend: result.visual_legend } : {}),
          warnings: result.packed.warnings,
          patch_summary: result.patch_summary,
          validation_ok: result.validation_ok,
          validation_errors: result.validation_errors,
          placed_blocks: result.packed.placedBlocks.map((pb) => ({
            block_id: pb.blockId,
            variant_id: pb.variantId,
            origin_mm: [pb.originXMm, pb.originYMm],
            rotation_deg: pb.rotationDeg,
            pinned: pb.pinned,
            fill_ratio: pb.fillRatio,
            aabb_mm: pb.aabb,
            collision_rect_count: pb.collisionRects.length,
            part_count: pb.partsWorld.length,
          })),
          ...(result.canvas_result ? { canvas_result: result.canvas_result } : {}),
          ...(body.include_patch === true ? { patch: result.patch } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/patch' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const action = typeof body.action === 'string' && body.action.trim() ? body.action.trim() : 'dry_run';
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return;
        }
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        const session = typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;

        if (action === 'list_staged') {
          sendJson(200, { ok: true, staged: blockFirst.listStagedPatches(cwd) });
          return;
        }
        if (action === 'review_staged') {
          const zoomRegionMm =
            body.zoom_region_mm && typeof body.zoom_region_mm === 'object' && !Array.isArray(body.zoom_region_mm)
              ? (() => {
                  const z = body.zoom_region_mm as Record<string, unknown>;
                  const minXMm = Number(z.minXMm ?? z.min_x_mm);
                  const minYMm = Number(z.minYMm ?? z.min_y_mm);
                  const maxXMm = Number(z.maxXMm ?? z.max_x_mm);
                  const maxYMm = Number(z.maxYMm ?? z.max_y_mm);
                  return Number.isFinite(minXMm) && Number.isFinite(minYMm) && Number.isFinite(maxXMm) && Number.isFinite(maxYMm)
                    ? { minXMm, minYMm, maxXMm, maxYMm }
                    : undefined;
                })()
              : undefined;
          const rev = await blockFirst.reviewStagedPatch({
            staged_id: typeof body.staged_id === 'string' ? body.staged_id : undefined,
            ...(zoomRegionMm ? { zoom_region_mm: zoomRegionMm } : {}),
            workspaceDir: cwd,
            session,
          });
          sendJson(rev.ok === false && rev.error ? 400 : 200, rev);
          return;
        }
        if (action === 'list_undo') {
          sendJson(200, { ok: true, checkpoints: pcbPatchService.listUndoCheckpoints(cwd) });
          return;
        }
        if (action === 'breaker_status') {
          sendJson(200, { ok: true, entries: pcbPatchService.getCircuitBreakerStatus(cwd) });
          return;
        }
        if (action === 'record_attempt') {
          const entry = pcbPatchService.recordProblemAttempt({
            workspaceDir: cwd,
            stage: typeof body.stage === 'string' ? body.stage : 'stage3',
            category: typeof body.category === 'string' ? body.category : 'drc',
            refs: Array.isArray(body.refs) ? (body.refs as string[]) : [],
            nets: Array.isArray(body.nets) ? (body.nets as string[]) : [],
            metric: Number(body.metric ?? 1),
            summary: typeof body.summary === 'string' ? body.summary : undefined,
            maxStrikes: typeof body.max_strikes === 'number' && Number.isFinite(body.max_strikes) ? body.max_strikes : 3,
          });
          sendJson(200, { ok: true, tripped: entry.tripped, entry });
          return;
        }
        if (action === 'undo') {
          const res = await pcbPatchService.undoCheckpoint({
            workspaceDir: cwd,
            checkpointId: typeof body.checkpoint_id === 'string' ? body.checkpoint_id : undefined,
            session,
          });
          sendJson(res.ok ? 200 : 400, res);
          return;
        }
        if (
          action === 'import_changes' ||
          action === 'detailed_drc' ||
          action === 'ratlines' ||
          action === 'screenshot' ||
          action === 'export'
        ) {
          const op: NativePcbOpInput = {
            action,
            ...(typeof body.schematic_uuid === 'string' ? { schematicUuid: body.schematic_uuid } : {}),
            ...(typeof body.force === 'boolean' ? { force: body.force } : {}),
            ...(typeof body.include_groups === 'boolean' ? { includeGroups: body.include_groups } : {}),
            ...(typeof body.filter_net === 'string' && body.filter_net.trim() ? { filterNet: body.filter_net.trim() } : {}),
            ...(typeof body.filter_type === 'string' && body.filter_type.trim() ? { filterType: body.filter_type.trim() } : {}),
            ...(typeof body.limit === 'number' && Number.isFinite(body.limit) ? { maxViolations: body.limit } : {}),
            ...(typeof body.max_ratlines === 'number' ? { maxRatlines: body.max_ratlines } : {}),
            ...(typeof body.mode_3d === 'boolean' ? { mode3d: body.mode_3d } : {}),
            ...(body.zoom_region_mm && typeof body.zoom_region_mm === 'object' && !Array.isArray(body.zoom_region_mm)
              ? { zoomRegionMm: body.zoom_region_mm as NativePcbOpInput['zoomRegionMm'] }
              : {}),
            ...(typeof body.export_kind === 'string'
              ? { exportKind: body.export_kind as NativePcbOpInput['exportKind'] }
              : {}),
            ...(typeof body.export_format === 'string' ? { exportFormat: body.export_format } : {}),
            ...(typeof body.output_dir === 'string' ? { outputDir: body.output_dir } : {}),
            ...(typeof body.file_name === 'string' ? { fileName: body.file_name } : {}),
          };
          const res = await pcbPatchService.runNativeOp({ op, workspaceDir: cwd, session });
          sendJson(res.ok === false ? 400 : 200, res);
          return;
        }

        if (action === 'apply' && typeof body.staged_id === 'string' && body.staged_id.trim()) {
          const safeClearanceMm =
            typeof body.min_clearance_mm === 'number' && Number.isFinite(body.min_clearance_mm)
              ? Math.max(0.15, body.min_clearance_mm)
              : 0.15;
          const res = await blockFirst.applyStagedPatch({
            staged_id: body.staged_id.trim(),
            workspaceDir: cwd,
            session,
            min_clearance_mm: safeClearanceMm,
            enforce_board_containment: true,
          });
          sendJson(res.ok ? 200 : 400, res);
          return;
        }

        const patch = body.patch as PcbPatch | undefined;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          sendJson(400, { ok: false, error: '缺少 patch 或 staged_id 参数' });
          return;
        }
        if (action === 'apply') {
          // Never allow live `apply` callers to disable board containment or lower clearance below safety floor!
          const safeClearanceMm =
            typeof body.min_clearance_mm === 'number' && Number.isFinite(body.min_clearance_mm)
              ? Math.max(0.15, body.min_clearance_mm)
              : 0.15;
          const res = await pcbPatchService.applyPatch({
            patch,
            workspaceDir: cwd,
            session,
            options: {
              minClearanceMm: safeClearanceMm,
              enforceBoardContainment: true,
            },
          });
          sendJson(res.ok ? 200 : 400, res);
          return;
        }

        const res = await pcbPatchService.dryRunPatch({
          patch,
          workspaceDir: cwd,
          session,
          options: {
            ...(typeof body.min_clearance_mm === 'number' && Number.isFinite(body.min_clearance_mm)
              ? { minClearanceMm: Math.max(0, body.min_clearance_mm) }
              : {}),
            ...(typeof body.enforce_board_containment === 'boolean'
              ? { enforceBoardContainment: body.enforce_board_containment }
              : {}),
          },
        });
        sendJson(200, res);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/dfm' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return;
        }
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        const session = typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const rawMaterial =
          typeof body.board_material === 'string' && body.board_material.trim()
            ? body.board_material.trim()
            : typeof body.material === 'string' && body.material.trim()
              ? body.material.trim()
              : undefined;
        const rawOuterOz =
          typeof body.copper_weight_oz === 'number' && Number.isFinite(body.copper_weight_oz)
            ? body.copper_weight_oz
            : typeof body.outer_copper_oz === 'number' && Number.isFinite(body.outer_copper_oz)
              ? body.outer_copper_oz
              : undefined;
        const rawInnerOz =
          typeof body.inner_copper_weight_oz === 'number' && Number.isFinite(body.inner_copper_weight_oz)
            ? body.inner_copper_weight_oz
            : typeof body.inner_copper_oz === 'number' && Number.isFinite(body.inner_copper_oz)
              ? body.inner_copper_oz
              : undefined;
        const rawSmt =
          body.smt_tier === 'economic' || body.smt_tier === 'economy' || body.smt_standard === 'economy'
            ? 'economy'
            : body.smt_tier === 'standard' || body.smt_standard === 'standard'
              ? 'standard'
              : undefined;
        const dfmOpts: PcbDfmCheckOptions = {
          workspaceDir: cwd,
          session,
          ...(rawMaterial ? { material: rawMaterial } : {}),
          ...(typeof body.board_thickness_mm === 'number' && Number.isFinite(body.board_thickness_mm)
            ? { board_thickness_mm: body.board_thickness_mm }
            : {}),
          ...(rawOuterOz !== undefined ? { outer_copper_oz: rawOuterOz } : {}),
          ...(rawInnerOz !== undefined ? { inner_copper_oz: rawInnerOz } : {}),
          ...(rawSmt ? { smt_standard: rawSmt } : {}),
          ...(typeof body.include_smt === 'boolean' ? { include_smt: body.include_smt } : {}),
          ...(typeof body.allow_via_in_pad === 'boolean' ? { allow_via_in_pad: body.allow_via_in_pad } : {}),
          ...(typeof body.check_same_net_pad_spacing_mm === 'number' && Number.isFinite(body.check_same_net_pad_spacing_mm)
            ? { check_same_net_pad_spacing_mm: body.check_same_net_pad_spacing_mm }
            : {}),
          ...(body.open_in_external_dfm === 'none' ||
          body.open_in_external_dfm === 'jlc' ||
          body.open_in_external_dfm === 'cam350'
            ? { open_in_external_dfm: body.open_in_external_dfm }
            : {}),
          ...(typeof body.external_dfm_path === 'string' && body.external_dfm_path.trim()
            ? { external_dfm_path: body.external_dfm_path.trim() }
            : {}),
        };
        const report = await pcbDfmService.runDfmCheck(dfmOpts);
        sendJson(200, report);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/simulate' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return;
        }
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        const session = typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const simOpts: PcbSimulateOptions = {
          workspaceDir: cwd,
          session,
          ...(Array.isArray(body.analyses) ? { analyses: body.analyses as PcbSimulateOptions['analyses'] } : {}),
          ...(typeof body.stackup_preset === 'string' && body.stackup_preset.trim()
            ? { stackup_preset: body.stackup_preset.trim() as PcbSimulateOptions['stackup_preset'] }
            : {}),
          ...(typeof body.copper_weight_oz === 'number' && Number.isFinite(body.copper_weight_oz)
            ? { copper_weight_oz: body.copper_weight_oz }
            : {}),
          ...(typeof body.ambient_temp_c === 'number' && Number.isFinite(body.ambient_temp_c)
            ? { ambient_temp_c: body.ambient_temp_c }
            : {}),
          ...(Array.isArray(body.power_loads)
            ? { power_loads: body.power_loads as PcbSimulateOptions['power_loads'] }
            : {}),
          ...(Array.isArray(body.diff_pairs)
            ? { diff_pairs: body.diff_pairs as PcbSimulateOptions['diff_pairs'] }
            : {}),
          ...(Array.isArray(body.critical_nets)
            ? { critical_nets: body.critical_nets as PcbSimulateOptions['critical_nets'] }
            : {}),
          ...(Array.isArray(body.power_dissipation)
            ? { power_dissipation: body.power_dissipation as PcbSimulateOptions['power_dissipation'] }
            : {}),
        };
        const report = await pcbSimulateService.runSimulation(simOpts);
        sendJson(200, report);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/tools/search' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'audit', 'general'],
            body,
          }).ok
        ) {
          return;
        }
        const items = blockFirst.searchTools({
          query: typeof body.query === 'string' ? body.query : undefined,
          kind:
            body.kind === 'block' ||
            body.kind === 'patch' ||
            body.kind === 'analyze' ||
            body.kind === 'cli_script'
              ? body.kind
              : undefined,
          category: typeof body.category === 'string' ? (body.category as never) : undefined,
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
          source: body.source === 'builtin' || body.source === 'script' ? body.source : undefined,
          include_disabled: body.include_disabled === true,
          limit: typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : 12,
        });
        sendJson(200, { ok: true, count: items.length, stats: blockFirst.getToolStats(), tools: items });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/tools/spec' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const wantsSource = body.include_source === true;
        if (
          !enforceAgentRbac({
            allowedRoles: wantsSource
              ? ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'general']
              : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'audit', 'general'],
            body,
          }).ok
        ) {
          return;
        }
        const toolId = typeof body.tool_id === 'string' ? body.tool_id.trim() : '';
        if (!toolId) {
          sendJson(400, { ok: false, error: '缺少 tool_id 参数' });
          return;
        }
        const spec = blockFirst.getToolSpec(toolId, wantsSource);
        if (!spec) {
          sendJson(404, { ok: false, error: `PCB 脚本工具库未找到工具：${toolId}` });
          return;
        }
        sendJson(200, { ok: true, spec });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/tools/run' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const modeRaw =
          body.mode === 'tool' ||
          body.mode === 'sandbox' ||
          body.mode === 'cli_doc' ||
          body.mode === 'cli_script'
            ? body.mode
            : undefined;
        const callerToolId = typeof body.tool_id === 'string' ? body.tool_id.trim() : '';
        const wantsApply = body.apply === true;
        const rbac = enforceAgentRbac({
          allowedRoles: resolveToolsRunAllowedRoles(body),
          body,
          checkModuleScope: true,
        });
        if (!rbac.ok) {
          return;
        }
        const callerRole = rbac.resolved.identity?.role;
        const boundModuleId = rbac.resolved.identity?.moduleId?.trim() || undefined;
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        const result = await blockFirst.runTool({
          mode: modeRaw,
          tool_id: callerToolId || undefined,
          script: typeof body.script === 'string' ? body.script : undefined,
          params:
            body.params && typeof body.params === 'object' && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : undefined,
          doc_target: body.doc_target === 'format' ? 'format' : body.doc_target === 'api' ? 'api' : undefined,
          doc_search: typeof body.doc_search === 'string' ? body.doc_search : undefined,
          doc_class: typeof body.doc_class === 'string' ? body.doc_class : undefined,
          doc_method: typeof body.doc_method === 'string' ? body.doc_method : undefined,
          read_only: body.read_only === true,
          block_id: typeof body.block_id === 'string' ? body.block_id : undefined,
          boundModuleId,
          apply: wantsApply,
          include_patch: body.include_patch === true,
          timeout_ms: typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms) ? body.timeout_ms : undefined,
          callerRole,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(result.ok === false ? 400 : 200, result);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/tools/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const kind =
          body.kind === 'block' ||
          body.kind === 'patch' ||
          body.kind === 'analyze' ||
          body.kind === 'cli_script'
            ? body.kind
            : null;
        const rbac = enforceAgentRbac({
          allowedRoles:
            kind === 'cli_script' || kind === 'patch'
              ? ['pcb_floorplan', 'general']
              : ['pcb_floorplan', 'pcb_layout', 'general'],
          body,
        });
        if (!rbac.ok) {
          return;
        }
        const cwd = resolveTrustedPcbCwd(body, rbac.resolved);
        if (!kind) {
          sendJson(400, { ok: false, error: 'kind 须为 block / patch / analyze / cli_script' });
          return;
        }
        const res = await blockFirst.saveScriptTool({
          input: {
            tool_id: String(body.tool_id ?? ''),
            kind,
            category: typeof body.category === 'string' ? (body.category as never) : kind === 'cli_script' ? 'cli' : 'custom',
            title: String(body.title ?? ''),
            summary: String(body.summary ?? ''),
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
            params_schema:
              body.params_schema && typeof body.params_schema === 'object'
                ? (body.params_schema as Record<string, unknown>)
                : undefined,
            returns_spec: typeof body.returns_spec === 'string' ? body.returns_spec : undefined,
            preconditions: Array.isArray(body.preconditions) ? (body.preconditions as string[]) : undefined,
            examples: Array.isArray(body.examples)
              ? (body.examples as Array<{ title: string; params: Record<string, unknown> }>)
              : undefined,
            notes: typeof body.notes === 'string' ? body.notes : undefined,
            script_source: String(body.script_source ?? body.script ?? ''),
            test_input:
              body.smoke_test_params && typeof body.smoke_test_params === 'object'
                ? (body.smoke_test_params as Record<string, unknown>)
                : undefined,
          },
          smokeTestParams:
            body.smoke_test_params && typeof body.smoke_test_params === 'object'
              ? (body.smoke_test_params as Record<string, unknown>)
              : undefined,
          callerRole: rbac.resolved.identity?.role,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(res.ok ? 200 : 400, res);
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/floorplan/draft' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        const brief: PcbBrief | null =
          body.brief && typeof body.brief === 'object' && !Array.isArray(body.brief)
            ? (body.brief as PcbBrief)
            : cwd
              ? readPcbBrief(cwd)
              : null;
        let scene: Parameters<typeof buildMacroFloorplanDraft>[0] | null =
          body.scene && typeof body.scene === 'object' && !Array.isArray(body.scene)
            ? (body.scene as Parameters<typeof buildMacroFloorplanDraft>[0])
            : null;
        const idObj =
          body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
            ? (body.identity as Record<string, unknown>)
            : undefined;
        const gateIdObj =
          body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
            ? (body.gateIdentity as Record<string, unknown>)
            : undefined;
        const revCheck = resolveAndVerifyBoardRevisionInput({
          top: body.boardRevision,
          identity: idObj?.boardRevision,
          gateIdentity: gateIdObj?.boardRevision,
        });
        if (!revCheck.ok) {
          sendJson(409, { ok: false, code: revCheck.code, error: revCheck.error });
          return;
        }
        const hasExplicitIdentity = Boolean(
          idObj ||
            gateIdObj ||
            (typeof body.projectUuid === 'string' && body.projectUuid.trim()) ||
            (typeof body.pcbUuid === 'string' && body.pcbUuid.trim()),
        );
        if (!scene) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
          scene = snap.scene;
        } else if (hasExplicitIdentity) {
          const explicitIdentity = resolvePcbBoardIdentity(body);
          const sceneCheck = validateSceneMatchesIdentity(scene, explicitIdentity);
          if (!sceneCheck.ok) {
            sendJson(409, {
              ok: false,
              code: sceneCheck.code,
              error: sceneCheck.error,
              partitionKey: normalizeBoardPartitionKey(explicitIdentity),
            });
            return;
          }
        }
        const usedCallerScene = Boolean(body.scene && typeof body.scene === 'object' && !Array.isArray(body.scene));
        const sceneProjectUuid = scene?.target?.project;
        // Auto-wire `has_sch = 1` schematic layout hints: explicit body -> live probe (when matching PCB) -> project-verified `.eda-agent/sch-layout-hints.json`
        let resolvedSchematicCoords: NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['schematicCoords'];
        if (body.schematicCoords && typeof body.schematicCoords === 'object' && !Array.isArray(body.schematicCoords)) {
          resolvedSchematicCoords = body.schematicCoords as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['schematicCoords'];
        } else {
          const cachedHints = cwd ? loadSchematicLayoutHints(cwd, sceneProjectUuid) : null;
          const sceneRefSet = new Set((scene?.parts ?? []).map((p) => p.ref.trim().toUpperCase()));
          let cacheOverlap = 0;
          if (cachedHints) {
            for (const k of Object.keys(cachedHints)) {
              if (sceneRefSet.has(k.trim().toUpperCase())) cacheOverlap += 1;
            }
          }
          const cacheGood =
            Boolean(cachedHints) && cacheOverlap >= Math.min(4, Math.ceil(sceneRefSet.size * 0.45));
          if (cacheGood) {
            resolvedSchematicCoords = cachedHints!;
          } else {
            try {
              const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2500 });
              if (schPlacements.size > 0) {
                let liveOverlap = 0;
                for (const k of schPlacements.keys()) {
                  if (sceneRefSet.has(k.trim().toUpperCase())) liveOverlap += 1;
                }
                if (liveOverlap >= Math.min(3, Math.ceil(sceneRefSet.size * 0.3))) {
                  const converted = readOnlyPlacementsToMacroHints(schPlacements);
                  if (Object.keys(converted).length > 0) {
                    resolvedSchematicCoords = converted;
                    if (cwd) saveSchematicLayoutHints(cwd, converted, sceneProjectUuid);
                  }
                }
              }
            } catch {
              /* schematic hints are strictly optional */
            }
            if (!resolvedSchematicCoords && cachedHints) {
              resolvedSchematicCoords = cachedHints;
            }
          }
        }
        const edgePrefsRaw = body.edgePreferences ?? body.edge_preferences;
        const draftOpts: Parameters<typeof buildMacroFloorplanDraft>[2] = {
          ...(body.moduleMap && typeof body.moduleMap === 'object' && !Array.isArray(body.moduleMap)
            ? { moduleMap: body.moduleMap as Record<string, string> }
            : {}),
          ...(Array.isArray(body.lockedRefs) ? { lockedRefs: body.lockedRefs.map(String) } : {}),
          ...(edgePrefsRaw && typeof edgePrefsRaw === 'object' && !Array.isArray(edgePrefsRaw)
            ? { edgePreferences: edgePrefsRaw as Record<string, string> }
            : {}),
          ...(resolvedSchematicCoords ? { schematicCoords: resolvedSchematicCoords } : {}),
          ...(typeof body.refinerSteps === 'number' ? { refinerSteps: body.refinerSteps } : {}),
          ...(typeof body.densityFactor === 'number' ? { densityFactor: body.densityFactor } : {}),
          ...(typeof body.minModuleGapMm === 'number' ? { minModuleGapMm: body.minModuleGapMm } : {}),
          ...(typeof body.edgeMarginMm === 'number' ? { edgeMarginMm: body.edgeMarginMm } : {}),
          ...(typeof body.legalizeWithRust === 'boolean' ? { legalizeWithRust: body.legalizeWithRust } : {}),
          ...(body.partitionOptions && typeof body.partitionOptions === 'object' && !Array.isArray(body.partitionOptions)
            ? { partitionOptions: body.partitionOptions as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['partitionOptions'] }
            : {}),
          ...(body.reconcileOptions && typeof body.reconcileOptions === 'object' && !Array.isArray(body.reconcileOptions)
            ? { reconcileOptions: body.reconcileOptions as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['reconcileOptions'] }
            : {}),
          ...(body.moduleSpecs && typeof body.moduleSpecs === 'object' && !Array.isArray(body.moduleSpecs)
            ? { moduleSpecs: body.moduleSpecs as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['moduleSpecs'] }
            : {}),
          ...(Array.isArray(body.layoutGuidelines)
            ? { layoutGuidelines: body.layoutGuidelines as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['layoutGuidelines'] }
            : {}),
        };
        const draft = await buildMacroFloorplanDraft(scene, brief, draftOpts);
        const wantSaveFloorplan = body.save_floorplan === true || body.saveFloorplan === true;
        const wantLock = body.lock === true || body.autoLock === true;
        const identity = resolvePcbBoardIdentity(body, undefined, scene.target);
        let verifiedWorkOrdersHash: string | undefined;
        if (draft.lockable === true && draft.workOrders.length > 0) {
          const rec = pcbGateRegistry.recordVerifiedWorkOrders(identity, draft.workOrders, {
            ...(revCheck.boardRevision ? { boardRevision: revCheck.boardRevision } : {}),
            source: 'floorplan_draft',
          });
          if (!rec.ok) {
            sendJson(409, {
              ok: false,
              code: rec.code,
              error: rec.error ?? '已核验工单登记被 PCB 门禁拒绝',
              locked: false,
              partitionKey: normalizeBoardPartitionKey(identity),
              ...draft,
            });
            return;
          }
          verifiedWorkOrdersHash = rec.verifiedWorkOrdersHash;
        }
        // Only cache verified/feasible drafts (never poison cache with failed/409/unvalidated caller-scene drafts!)
        const allowCache =
          Boolean(cwd) &&
          draft.feasible &&
          draft.partitionReport.valid &&
          Boolean(draft.suggestedFloorplan) &&
          (!usedCallerScene || hasExplicitIdentity);
        if (allowCache && cwd) {
          cacheLatestMacroDraft(cwd, draft, {
            projectUuid: identity.projectUuid,
            pcbUuid: identity.pcbUuid,
            boardRevision: revCheck.boardRevision,
          });
        }

        let savedFloorplanPaths: { yaml_path: string; md_path: string } | undefined;
        let saveFloorplanError: string | undefined;
        if (wantSaveFloorplan) {
          if (!cwd) {
            saveFloorplanError = '缺少工作区 cwd，无法落盘 .eda-agent/pcb-floorplan.yaml';
          } else if (!draft.suggestedFloorplan || !draft.floorplanQuality?.valid) {
            const blockers = (draft.floorplanQuality?.issues ?? [])
              .filter((i) => i.severity === 'blocker')
              .map((i) => i.summary)
              .slice(0, 4);
            saveFloorplanError = `合成规划方案存在阻断性几何问题，未落盘 pcb-floorplan.yaml：${blockers.join('；') || 'floorplanQuality.valid=false'}`;
          } else {
            try {
              const saved = savePcbFloorplan(cwd, draft.suggestedFloorplan);
              savedFloorplanPaths = { yaml_path: saved.yamlPath, md_path: saved.mdPath };
            } catch (saveErr) {
              saveFloorplanError = saveErr instanceof Error ? saveErr.message : String(saveErr);
            }
          }
        }
        if (wantLock) {
          if (wantSaveFloorplan && !savedFloorplanPaths) {
            sendJson(409, {
              ok: false,
              code: 'floorplan_save_failed',
              error: saveFloorplanError ?? '未能成功落盘 pcb-floorplan.yaml，已中止锁单',
              locked: false,
              ...draft,
            });
            return;
          }
          if (draft.lockable !== true) {
            sendJson(409, {
              ok: false,
              code: 'draft_not_lockable',
              error: `整板宏规划草案不可锁单 (lockable=false, baselineStatus=${draft.baselineStatus}, feasible=${draft.feasible})`,
              locked: false,
              ...draft,
            });
            return;
          }
          const lockExec = pcbGateRegistry.executeAction(identity, 'lock_floorplan', {
            workOrders: draft.workOrders,
            ...(revCheck.boardRevision ? { boardRevision: revCheck.boardRevision } : {}),
            ...(idObj ? { identity: idObj } : {}),
            ...(gateIdObj ? { gateIdentity: gateIdObj } : {}),
          });
          if (!lockExec.ok) {
            sendJson(409, {
              ok: false,
              ...(lockExec.actionResult.code ? { code: lockExec.actionResult.code } : {}),
              error: lockExec.actionResult.error ?? '锁单被 PCB 门禁拒绝',
              locked: false,
              partitionKey: lockExec.partitionKey,
              lockResult: lockExec.actionResult,
              snapshot: lockExec.snapshot,
              ...draft,
            });
            return;
          }
          sendJson(200, {
            ok: true,
            locked: true,
            partitionKey: lockExec.partitionKey,
            ...(verifiedWorkOrdersHash ? { verifiedWorkOrdersHash } : {}),
            ...(savedFloorplanPaths ? { savedFloorplan: savedFloorplanPaths } : {}),
            lockResult: lockExec.actionResult,
            snapshot: lockExec.snapshot,
            ...draft,
          });
          return;
        }
        sendJson(200, {
          ok: true,
          ...(verifiedWorkOrdersHash
            ? { verifiedWorkOrdersHash, partitionKey: normalizeBoardPartitionKey(identity) }
            : {}),
          ...(savedFloorplanPaths ? { savedFloorplan: savedFloorplanPaths } : {}),
          ...(saveFloorplanError ? { saveFloorplanError } : {}),
          ...draft,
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
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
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
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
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
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return;
        }
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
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

    const isStrictAnonymousHealthCaller = (): boolean => {
      if (!strictAgentIdentity) return false;
      const resolved = agentIdentityRegistry.resolveRequestIdentity(req.headers);
      return !resolved.ok || !resolved.verified;
    };

    const redactHealthPaths = (val: unknown): unknown => {
      if (typeof val === 'string') {
        if (/^[A-Za-z]:[\\/]/.test(val) || /^\/(?:Users|home|var|opt|etc|tmp|mnt|srv)\//.test(val)) {
          return '[redacted]';
        }
        return val
          .replace(/[A-Za-z]:[\\/][^\s"'`(),;]+/g, '[redacted]')
          .replace(/\/(?:Users|home|var|opt|etc|tmp|mnt|srv)\/[^\s"'`(),;]+/g, '[redacted]');
      }
      if (Array.isArray(val)) return val.map(redactHealthPaths);
      if (val && typeof val === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (/path|dir|binary|script|python|executable|home/i.test(k)) continue;
          out[k] = redactHealthPaths(v);
        }
        return out;
      }
      return val;
    };

    if (urlPath === '/api/eda/pcb/rust-core/status' && req.method === 'GET') {
      const payload = { ok: true, ...getRustCoreStatus() };
      sendJson(
        200,
        isStrictAnonymousHealthCaller()
          ? { ...(redactHealthPaths(payload) as Record<string, unknown>), mode: 'health_summary', authenticated: false }
          : payload,
      );
      return;
    }

    if (urlPath === '/api/eda/neural/status' && req.method === 'GET') {
      const payload = {
        ok: true,
        ...getNeuralModelStatus(),
        senseRustReady: getRustCoreStatus().available,
      };
      sendJson(
        200,
        isStrictAnonymousHealthCaller()
          ? { ...(redactHealthPaths(payload) as Record<string, unknown>), mode: 'health_summary', authenticated: false }
          : payload,
      );
      return;
    }

    if (urlPath === '/api/eda/neural/reload' && req.method === 'POST') {
      try {
        const status = await reloadNeuralModelRegistryFromConfig();
        sendJson(200, {
          ok: true,
          ...status,
          senseRustReady: getRustCoreStatus().available,
        });
      } catch (e) {
        sendJson(500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/neural/test' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rawModelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        if (rawModelId && !(NEURAL_MODEL_IDS as readonly string[]).includes(rawModelId)) {
          sendJson(400, { ok: false, error: `未知神经模型 ID: ${rawModelId}` });
          return;
        }
        const modelId = rawModelId ? (rawModelId as NeuralModelId) : undefined;
        const result = await testNeuralRuntime(modelId ? { modelId } : undefined);
        sendJson(200, { ...result });
      } catch (e) {
        const statusCode = e instanceof InvalidJsonBodyError ? 400 : 500;
        sendJson(statusCode, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/workorder/reconcile' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['audit', 'pcb_handoff', 'pcb_floorplan', 'general'], body }).ok) {
          return;
        }
        const effectiveInput: WorkOrderReconcileSuiteInput = {
          ...(body as unknown as WorkOrderReconcileSuiteInput),
        };
        const explicitCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
        const allowAutoCapture =
          body.auto_capture === true || (Boolean(explicitCwd) && body.auto_capture !== false);
        const autoCaptured = { briefModules: false, pcbScene: false };
        let capturedSceneTarget:
          | { project?: string; pcb?: string; revision?: string }
          | undefined;

        if (allowAutoCapture) {
          const cwd = explicitCwd || resolveWorkspaceForProject();
          const hasWorkOrdersOnly =
            Array.isArray(effectiveInput.workOrders) &&
            effectiveInput.workOrders.length > 0 &&
            effectiveInput.briefModules === undefined &&
            effectiveInput.pcbParts === undefined;

          if (!hasWorkOrdersOnly && effectiveInput.briefModules === undefined && cwd) {
            const brief = readPcbBrief(cwd);
            if (brief && brief.modules.length > 0) {
              effectiveInput.briefModules = buildBriefModulesFromPcbBrief(brief);
              autoCaptured.briefModules = true;
            }
          }

          const needSceneForBrief =
            effectiveInput.briefModules !== undefined && effectiveInput.pcbParts === undefined;
          const needSceneForPartition =
            Array.isArray(effectiveInput.workOrders) &&
            effectiveInput.workOrders.length > 0 &&
            (effectiveInput.boardRefs === undefined || effectiveInput.boardOutline === undefined);

          if (needSceneForBrief || needSceneForPartition) {
            try {
              const requestedSession =
                typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
              const snap = await capturePcbSceneReadOnly(
                options.pcbCliOverride ?? bridge,
                withCanvasLock,
                requestedSession,
              );
              const baseline = buildPcbBaselineFromScene(snap.scene);
              capturedSceneTarget = snap.scene.target;
              autoCaptured.pcbScene = true;
              if (needSceneForBrief) {
                effectiveInput.pcbParts = baseline.pcbParts;
                if (effectiveInput.pcbNets === undefined) {
                  effectiveInput.pcbNets = baseline.pcbNets;
                }
              }
              if (needSceneForPartition) {
                if (effectiveInput.boardRefs === undefined) {
                  effectiveInput.boardRefs = baseline.boardRefs;
                }
                if (effectiveInput.boardOutline === undefined) {
                  effectiveInput.boardOutline = baseline.boardOutline;
                }
              }
            } catch (captureErr) {
              if (body.auto_capture === true) {
                const msg = captureErr instanceof Error ? captureErr.message : String(captureErr);
                sendJson(400, {
                  ok: false,
                  status: 'no_baseline',
                  reconcileStatus: 'no_baseline',
                  partitionStatus: needSceneForPartition ? 'no_baseline' : 'not_run',
                  reconcile: null,
                  partition: null,
                  error: `自动采集 live PCB 实板基准失败：${msg}（请确认已在嘉立创 EDA 打开目标 PCB 文档且边框层 Layer 11 已形成有效闭合板框）`,
                });
                return;
              }
              // Otherwise fall through to deterministic not_run / no_baseline response
            }
          }
        }

        const suite = runWorkOrderReconcileSuite(effectiveInput);
        if (suite.status === 'not_run' || suite.status === 'no_baseline') {
          sendJson(400, { ...suite, ok: false });
          return;
        }
        const idObj =
          body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
            ? (body.identity as Record<string, unknown>)
            : undefined;
        const gateIdObj =
          body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
            ? (body.gateIdentity as Record<string, unknown>)
            : undefined;
        const hasIdentity = Boolean(
          idObj ||
            gateIdObj ||
            capturedSceneTarget ||
            (typeof body.projectUuid === 'string' && body.projectUuid.trim()) ||
            (typeof body.pcbUuid === 'string' && body.pcbUuid.trim()) ||
            (typeof body.workspacePath === 'string' && body.workspacePath.trim()) ||
            (typeof body.cwd === 'string' && body.cwd.trim()),
        );
        let verifiedWorkOrdersMeta: Record<string, unknown> | undefined;
        if (
          suite.status === 'passed' &&
          hasIdentity &&
          Array.isArray(effectiveInput.workOrders) &&
          effectiveInput.workOrders.length > 0
        ) {
          const revCheck = resolveAndVerifyBoardRevisionInput({
            top: body.boardRevision,
            identity: idObj?.boardRevision,
            gateIdentity: gateIdObj?.boardRevision,
          });
          if (!revCheck.ok) {
            sendJson(409, { ...suite, ok: false, code: revCheck.code, error: revCheck.error });
            return;
          }
          const identity = resolvePcbBoardIdentity(body, undefined, capturedSceneTarget);
          const rec = pcbGateRegistry.recordVerifiedWorkOrders(
            identity,
            effectiveInput.workOrders as ModuleWorkOrder[],
            {
              ...(revCheck.boardRevision ? { boardRevision: revCheck.boardRevision } : {}),
              source: 'workorder_reconcile',
            },
          );
          if (!rec.ok) {
            sendJson(409, {
              ...suite,
              ok: false,
              code: rec.code,
              error: rec.error ?? '已核验工单登记被 PCB 门禁拒绝',
            });
            return;
          }
          verifiedWorkOrdersMeta = {
            partitionKey: normalizeBoardPartitionKey(identity),
            verifiedWorkOrdersHash: rec.verifiedWorkOrdersHash,
            boardRevision: rec.boardRevision,
          };
        }
        sendJson(200, {
          ...suite,
          ...(autoCaptured.briefModules || autoCaptured.pcbScene ? { auto_captured: autoCaptured } : {}),
          ...(verifiedWorkOrdersMeta ? { verifiedWorkOrders: verifiedWorkOrdersMeta } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/passive-array/plan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_layout', 'general'], body, checkModuleScope: true }).ok) {
          return;
        }
        const autoCapture = body.auto_capture !== false;
        let workOrder =
          body.workOrder && typeof body.workOrder === 'object' && !Array.isArray(body.workOrder)
            ? (body.workOrder as ModuleWorkOrder)
            : null;
        let parts = Array.isArray(body.parts) ? (body.parts as PlacerPart[]) : null;
        let nets = Array.isArray(body.nets) ? (body.nets as PlacerNet[]) : [];
        const autoCaptured = { workOrder: false, parts: false, nets: false };

        if (!workOrder && autoCapture) {
          const targetModuleId =
            (typeof body.moduleId === 'string' && body.moduleId.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            '';
          if (targetModuleId) {
            const identity = resolvePcbBoardIdentity(body);
            const sched = pcbGateRegistry.get(identity);
            const locked = sched?.getLockedMacroWorkOrder(targetModuleId) ?? null;
            if (locked) {
              workOrder = locked;
              autoCaptured.workOrder = true;
            }
          }
        }

        if (workOrder && !parts && autoCapture) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(
              options.pcbCliOverride ?? bridge,
              withCanvasLock,
              requestedSession,
            );
            const normWo = coerceMacroWorkOrder(workOrder as unknown as Record<string, unknown>);
            const allowedRefs = new Set([
              ...normWo.refs.map(normalizeRef),
              ...normWo.dnpRefs.map(normalizeRef),
            ]);
            const dnpSet = new Set(normWo.dnpRefs.map(normalizeRef));
            const capturedParts = snap.scene.parts
              .filter((p) => allowedRefs.has(normalizeRef(p.ref)))
              .map((p) => scenePartToPlacerPart(p, dnpSet));
            if (capturedParts.length > 0) {
              parts = capturedParts;
              autoCaptured.parts = true;
              if (nets.length === 0) {
                const netMap = new Map<string, Array<{ ref: string; pin: string }>>();
                for (const part of capturedParts) {
                  for (const pin of part.pins) {
                    if (!pin.net) continue;
                    const arr = netMap.get(pin.net) ?? [];
                    arr.push({ ref: part.ref, pin: pin.number });
                    netMap.set(pin.net, arr);
                  }
                }
                nets = Array.from(netMap.entries()).map(([name, pinList]) => ({ name, pins: pinList }));
                autoCaptured.nets = true;
              }
            }
          } catch {
            /* fall through to strict 400 when live PCB session is unavailable */
          }
        }

        if (!workOrder || !parts) {
          sendJson(400, { ok: false, error: '缺少 workOrder 或 parts 参数' });
          return;
        }
        const result = planPassiveArrayLayout(
          workOrder,
          parts,
          nets,
          (body.options as PassiveArrayLayoutOptions | undefined) ?? {},
        );
        if (!result.ok) {
          sendJson(422, {
            ok: false,
            error: result.message,
            result,
            ...(autoCaptured.workOrder || autoCaptured.parts ? { auto_captured: autoCaptured } : {}),
          });
          return;
        }
        sendJson(200, {
          ok: true,
          result,
          ...(autoCaptured.workOrder || autoCaptured.parts ? { auto_captured: autoCaptured } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    if (urlPath === '/api/eda/pcb/gate/status' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET') {
          if (!enforceAgentRbac({ allowedRoles: PCB_GATE_STATUS_ROLES, query: reqUrl.searchParams }).ok) {
            return;
          }
          const identity = resolvePcbBoardIdentity(undefined, reqUrl.searchParams);
          const sched =
            pcbGateRegistry.get(identity) ??
            new PcbGateScheduler({ identity, boardRevision: identity.boardRevision });
          const partitionKey = normalizeBoardPartitionKey(sched.identity);
          sendJson(200, {
            ok: true,
            partitionKey,
            snapshot: sched.getSnapshot(),
            gates: {
              floorplan: sched.canStartFloorplan(),
              trunkRouting: sched.canStartTrunkRouting(),
              finalReview: sched.canStartFinalReview(),
            },
            ...(reqUrl.searchParams.get('list') === '1'
              ? { partitions: pcbGateRegistry.listPartitions() }
              : {}),
          });
          return;
        }

        const body = await readJsonBody();
        const identity = resolvePcbBoardIdentity(body, reqUrl.searchParams);
        const existingMatched = pcbGateRegistry.get(identity);
        const partitionKey = existingMatched
          ? normalizeBoardPartitionKey(existingMatched.identity)
          : normalizeBoardPartitionKey(identity);
        if (body.action === undefined) {
          if (!enforceAgentRbac({ allowedRoles: PCB_GATE_STATUS_ROLES, body, query: reqUrl.searchParams }).ok) {
            return;
          }
          const sched =
            existingMatched ??
            new PcbGateScheduler({ identity, boardRevision: identity.boardRevision });
          sendJson(200, {
            ok: true,
            partitionKey,
            snapshot: sched.getSnapshot(),
            gates: {
              floorplan: sched.canStartFloorplan(),
              trunkRouting: sched.canStartTrunkRouting(),
              finalReview: sched.canStartFinalReview(),
            },
          });
          return;
        }

        if (typeof body.action !== 'string') {
          sendJson(400, { ok: false, error: 'action 必须为非空字符串', partitionKey });
          return;
        }
        const action = body.action.trim();
        if (action === 'record_verified_workorders') {
          const existing = pcbGateRegistry.get(identity) ?? new PcbGateScheduler({ identity });
          sendJson(403, {
            ok: false,
            code: 'forbidden_internal_action',
            error:
              '禁止从公开接口调用内部动作 record_verified_workorders；工单核验摘要仅可由服务端 /api/eda/pcb/floorplan/draft (lockable=true) 或 /api/eda/pcb/workorder/reconcile (status=passed) 内部登记',
            partitionKey,
            actionResult: {
              ok: false,
              code: 'forbidden_internal_action',
              phase: existing.getSnapshot().phase,
              error: '禁止从公开接口调用内部动作 record_verified_workorders',
            },
            snapshot: existing.getSnapshot(),
            gates: {
              floorplan: existing.canStartFloorplan(),
              trunkRouting: existing.canStartTrunkRouting(),
              finalReview: existing.canStartFinalReview(),
            },
          });
          return;
        }
        if (action === 'status') {
          if (!enforceAgentRbac({ allowedRoles: PCB_GATE_STATUS_ROLES, body, query: reqUrl.searchParams }).ok) {
            return;
          }
          const sched =
            existingMatched ??
            new PcbGateScheduler({ identity, boardRevision: identity.boardRevision });
          sendJson(200, {
            ok: true,
            partitionKey: normalizeBoardPartitionKey(sched.identity),
            snapshot: sched.getSnapshot(),
            gates: {
              floorplan: sched.canStartFloorplan(),
              trunkRouting: sched.canStartTrunkRouting(),
              finalReview: sched.canStartFinalReview(),
            },
          });
          return;
        }
        const actionPolicy = PCB_GATE_ACTION_POLICIES[action];
        if (
          !enforceAgentRbac({
            allowedRoles: actionPolicy ? actionPolicy.allowedRoles : CANONICAL_AGENT_ROLES,
            body,
            query: reqUrl.searchParams,
            checkModuleScope: actionPolicy?.checkModuleScope,
          }).ok
        ) {
          return;
        }
        if (action !== 'sync_board_revision') {
          const idObj =
            body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
              ? (body.identity as Record<string, unknown>)
              : undefined;
          const gateIdObj =
            body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
              ? (body.gateIdentity as Record<string, unknown>)
              : undefined;
          const payloadObj =
            body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
              ? (body.payload as Record<string, unknown>)
              : undefined;
          const queryRev = reqUrl.searchParams.get('boardRevision') ?? undefined;
          const revPreCheck = resolveAndVerifyBoardRevisionInput({
            top: body.boardRevision,
            identity: idObj?.boardRevision,
            gateIdentity: gateIdObj?.boardRevision,
            payload: payloadObj?.boardRevision,
            argIdentity: queryRev ? { ...identity, boardRevision: queryRev } : identity,
          });
          if (!revPreCheck.ok) {
            const existing = pcbGateRegistry.get(identity) ?? new PcbGateScheduler({ identity });
            sendJson(409, {
              ok: false,
              code: revPreCheck.code,
              error: revPreCheck.error,
              partitionKey,
              actionResult: { ok: false, code: revPreCheck.code, error: revPreCheck.error },
              snapshot: existing.getSnapshot(),
              gates: {
                floorplan: existing.canStartFloorplan(),
                trunkRouting: existing.canStartTrunkRouting(),
                finalReview: existing.canStartFinalReview(),
              },
            });
            return;
          }
        }
        if (action === 'lock_floorplan' || action === 'lock_macro_workorders') {
          const draftObj =
            body.draft && typeof body.draft === 'object' && !Array.isArray(body.draft)
              ? (body.draft as Record<string, unknown>)
              : undefined;
          if (body.lockable === false || draftObj?.lockable === false) {
            const sched = pcbGateRegistry.getOrCreate(identity);
            sendJson(409, {
              ok: false,
              code: 'draft_not_lockable',
              error: '整板宏规划草案 lockable=false，禁止锁单',
              partitionKey,
              actionResult: { ok: false, code: 'draft_not_lockable', error: '整板宏规划草案 lockable=false，禁止锁单' },
              snapshot: sched.getSnapshot(),
              gates: {
                floorplan: sched.canStartFloorplan(),
                trunkRouting: sched.canStartTrunkRouting(),
                finalReview: sched.canStartFinalReview(),
              },
            });
            return;
          }
          // Support `use_latest_draft: true` on `lock_floorplan` so agents never have to re-paste offloaded workOrders
          const hasExplicitWorkOrders =
            Array.isArray(body.workOrders) ||
            (body.payload && typeof body.payload === 'object' && Array.isArray((body.payload as Record<string, unknown>).workOrders));
          if (!hasExplicitWorkOrders && body.use_latest_draft === true && identity.workspacePath) {
            const cached = getCachedLatestMacroDraft(identity.workspacePath, {
              projectUuid: existingMatched?.identity.projectUuid ?? identity.projectUuid,
              pcbUuid: existingMatched?.identity.pcbUuid ?? identity.pcbUuid,
              boardRevision: identity.boardRevision,
            });
            if (cached && cached.lockable === true && cached.workOrders.length > 0) {
              body.workOrders = cached.workOrders;
            }
          }
        }

        const exec = pcbGateRegistry.executeAction(identity, action, body);
        const sched = pcbGateRegistry.getOrCreate(identity);
        const gates = {
          floorplan: sched.canStartFloorplan(),
          trunkRouting: sched.canStartTrunkRouting(),
          finalReview: sched.canStartFinalReview(),
        };
        if (!exec.ok) {
          const errMsg = exec.actionResult.error ?? 'PCB 门禁动作执行失败';
          const errCode = typeof exec.actionResult.code === 'string' ? exec.actionResult.code : undefined;
          if (errCode === 'forbidden_internal_action') {
            sendJson(403, {
              ok: false,
              code: errCode,
              error: errMsg,
              partitionKey: exec.partitionKey,
              actionResult: exec.actionResult,
              snapshot: exec.snapshot,
              gates,
            });
            return;
          }
          const isGateConflictCode =
            errCode !== undefined &&
            (errCode === 'board_revision_mismatch' ||
              errCode === 'dispatch_epoch_mismatch' ||
              errCode === 'unverified_work_orders' ||
              errCode === 'invalid_work_orders' ||
              errCode === 'missing_digest_artifact' ||
              errCode === 'missing_trunk_summary_artifact' ||
              errCode === 'missing_drc_report' ||
              errCode === 'missing_drc_report_artifact' ||
              errCode === 'module_not_awaiting_digest' ||
              errCode === 'unconfirmed_layout_execution' ||
              errCode === 'invalid_artifact_content' ||
              errCode === 'invalid_drc_report_content' ||
              errCode === 'drc_report_failed_or_mismatch' ||
              errCode === 'zero_move_not_allowed' ||
              errCode === 'client_confirm_claim_forbidden' ||
              errCode === 'readback_not_verified' ||
              errCode.includes('mismatch') ||
              errCode.includes('missing_') ||
              errCode.includes('empty_') ||
              errCode.includes('invalid_') ||
              errCode.includes('drc_report_') ||
              errCode.includes('zero_move_') ||
              errCode.includes('client_confirm_') ||
              errCode.includes('readback_') ||
              errCode.includes('unverified') ||
              errCode.includes('artifact') ||
              errCode.includes('not_awaiting') ||
              errCode.includes('unconfirmed') ||
              errCode.includes('required'));
          const isBadInput =
            !isGateConflictCode &&
            (errMsg.includes('未知的 PCB 门禁动作') ||
              errMsg.includes('缺少 ') ||
              errMsg.includes('必须为'));
          sendJson(isBadInput ? 400 : 409, {
            ok: false,
            ...(errCode ? { code: errCode } : {}),
            error: errMsg,
            partitionKey: exec.partitionKey,
            actionResult: exec.actionResult,
            snapshot: exec.snapshot,
            gates,
          });
          return;
        }
        sendJson(200, {
          ok: true,
          partitionKey: exec.partitionKey,
          actionResult: exec.actionResult,
          snapshot: exec.snapshot,
          gates,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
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
          if (typeof result.ticket === 'string') migrateLayoutGateTicket(ticket, result.ticket);
          chatProposals.markApplied(proposal.id);
          sendJson(200, { ok: true, ...result });
          return;
        }

        const GATE_META_KEYS = new Set([
          'moduleId',
          'dispatchEpoch',
          'identity',
          'gateIdentity',
          'workspacePath',
          'cwd',
          'projectUuid',
          'pcbUuid',
          'boardRevision',
          'digestPath',
          'autoCompleteDigest',
          'enforceGate',
          'confirmVerified',
          'zeroMoveVerified',
          'gateContext',
        ]);
        const stripGateMeta = (src: Record<string, unknown>): Record<string, unknown> => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(src)) {
            if (!GATE_META_KEYS.has(k)) out[k] = v;
          }
          return out;
        };
        const layoutIdObj =
          bodyObj.identity && typeof bodyObj.identity === 'object' && !Array.isArray(bodyObj.identity)
            ? (bodyObj.identity as Record<string, unknown>)
            : undefined;
        const layoutGateIdObj =
          bodyObj.gateIdentity && typeof bodyObj.gateIdentity === 'object' && !Array.isArray(bodyObj.gateIdentity)
            ? (bodyObj.gateIdentity as Record<string, unknown>)
            : undefined;
        const revResolved = resolveAndVerifyBoardRevisionInput({
          top: bodyObj.boardRevision,
          identity: layoutIdObj?.boardRevision,
          gateIdentity: layoutGateIdObj?.boardRevision,
        });
        if (!revResolved.ok) {
          sendJson(409, { ok: false, code: revResolved.code, error: revResolved.error });
          return;
        }
        const boardRevision = revResolved.boardRevision;
        const rawDigestPath =
          typeof bodyObj.digestPath === 'string' && bodyObj.digestPath.trim()
            ? bodyObj.digestPath.trim()
            : undefined;
        const isLayoutGateConflictError = (msg: string): boolean =>
          msg.includes('work_order_mismatch_locked') ||
          msg.includes('work_order_hash_mismatch') ||
          msg.includes('scene_identity_mismatch') ||
          msg.includes('missing_scene_target') ||
          msg.includes('board_revision_mismatch') ||
          msg.includes('dispatch_epoch_mismatch') ||
          msg.includes('gate_partition_missing') ||
          msg.includes('gate_phase_invalid') ||
          msg.includes('gate_module_') ||
          msg.includes('P2 门禁拦截') ||
          msg.includes('门禁预检拦截') ||
          msg.includes('预览已过期或已撤销') ||
          msg.includes('预览已过期或已使用') ||
          msg.includes('正在布局') ||
          msg.includes('已达并发上限') ||
          msg.includes('未找到已锁定工单') ||
          msg.includes('尚未锁单');

        if (bodyObj.action === 'executeWorkOrder') {
          const moduleId = requestString(bodyObj.moduleId, 'moduleId').trim();
          let scene: Parameters<typeof executeWorkOrderWithGate>[0]['scene'] | null =
            bodyObj.scene && typeof bodyObj.scene === 'object' && !Array.isArray(bodyObj.scene)
              ? (bodyObj.scene as Parameters<typeof executeWorkOrderWithGate>[0]['scene'])
              : null;
          if (!scene) {
            const requestedSession =
              typeof bodyObj.session === 'string' && bodyObj.session.trim()
                ? bodyObj.session.trim()
                : undefined;
            const snap = await capturePcbSceneReadOnly(options.pcbCliOverride ?? bridge, withCanvasLock, requestedSession);
            scene = snap.scene;
          }
          const hasExplicitIdentity = Boolean(
            layoutIdObj ||
              layoutGateIdObj ||
              (typeof bodyObj.projectUuid === 'string' && bodyObj.projectUuid.trim()) ||
              (typeof bodyObj.pcbUuid === 'string' && bodyObj.pcbUuid.trim()),
          );
          if (hasExplicitIdentity) {
            const explicitIdentity = resolvePcbBoardIdentity(bodyObj);
            const explicitSceneCheck = validateSceneMatchesIdentity(scene, explicitIdentity);
            if (!explicitSceneCheck.ok) {
              sendJson(409, {
                ok: false,
                code: explicitSceneCheck.code,
                error: explicitSceneCheck.error,
                partitionKey: normalizeBoardPartitionKey(explicitIdentity),
              });
              return;
            }
          }
          const identity = resolvePcbBoardIdentity(bodyObj, undefined, scene.target);
          const partitionKey = normalizeBoardPartitionKey(identity);
          const sched = pcbGateRegistry.get(identity);
          if (!sched) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：当前板分片尚未锁定工单 ${moduleId}`,
              partitionKey,
            });
            return;
          }
          const schedSceneCheck = validateSceneMatchesIdentity(scene, sched.identity);
          if (!schedSceneCheck.ok) {
            sendJson(409, {
              ok: false,
              code: schedSceneCheck.code,
              error: schedSceneCheck.error,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return;
          }
          const lockedOrder = sched.getLockedMacroWorkOrder(moduleId);
          if (!lockedOrder) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：未找到已锁定工单 ${moduleId}`,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return;
          }
          const suppliedWorkOrder =
            bodyObj.workOrder && typeof bodyObj.workOrder === 'object' && !Array.isArray(bodyObj.workOrder)
              ? (bodyObj.workOrder as ModuleWorkOrder)
              : undefined;
          if (suppliedWorkOrder) {
            const woMatch = assertWorkOrderMatchesLocked(suppliedWorkOrder, lockedOrder);
            if (!woMatch.ok) {
              sendJson(409, {
                ok: false,
                code: woMatch.code,
                error: woMatch.error,
                partitionKey,
                snapshot: sched.getSnapshot(),
              });
              return;
            }
          }
          // V2-P0-05: Never forward untrusted HTTP confirmVerified/zeroMoveVerified flags!
          const gateRes = await executeWorkOrderWithGate({
            scheduler: sched,
            scene,
            moduleId,
            ...(suppliedWorkOrder ? { workOrder: suppliedWorkOrder } : {}),
            ...(boardRevision ? { boardRevision } : {}),
            ...(rawDigestPath ? { digestPath: rawDigestPath } : {}),
            ...(typeof bodyObj.autoCompleteDigest === 'boolean'
              ? { autoCompleteDigest: bodyObj.autoCompleteDigest }
              : {}),
            ...(bodyObj.dispatchOptions &&
            typeof bodyObj.dispatchOptions === 'object' &&
            !Array.isArray(bodyObj.dispatchOptions)
              ? {
                  dispatchOptions: bodyObj.dispatchOptions as Parameters<
                    typeof executeWorkOrderWithGate
                  >[0]['dispatchOptions'],
                }
              : {}),
          });
          sendJson(gateRes.ok ? 200 : 409, {
            ...gateRes,
            partitionKey,
            snapshot: sched.getSnapshot(),
          });
          return;
        }

        const hasWorkOrderContext =
          bodyObj.action === 'preview' &&
          (bodyObj.workOrder !== undefined ||
            (typeof bodyObj.moduleId === 'string' && bodyObj.moduleId.trim().length > 0));
        if (hasWorkOrderContext) {
          const forwardedBody = stripGateMeta(bodyObj);
          const rawWorkOrder =
            bodyObj.workOrder && typeof bodyObj.workOrder === 'object' && !Array.isArray(bodyObj.workOrder)
              ? (bodyObj.workOrder as Record<string, unknown>)
              : undefined;
          const targetModuleId =
            (typeof bodyObj.moduleId === 'string' && bodyObj.moduleId.trim()) ||
            (rawWorkOrder && typeof rawWorkOrder.moduleId === 'string' ? rawWorkOrder.moduleId.trim() : '');
          const identity = resolvePcbBoardIdentity(bodyObj);
          const partitionKey = normalizeBoardPartitionKey(identity);
          if (!targetModuleId) {
            sendJson(400, {
              ok: false,
              error: '携带 workOrder/moduleId 时必须提供有效的 moduleId',
              partitionKey,
            });
            return;
          }
          const sched = pcbGateRegistry.get(identity);
          if (!sched) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：当前板分片尚未锁定工单 ${targetModuleId}`,
              partitionKey,
            });
            return;
          }
          const lockedOrder = sched.getLockedMacroWorkOrder(targetModuleId);
          if (!lockedOrder) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：未找到已锁定工单 ${targetModuleId}`,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return;
          }
          if (rawWorkOrder) {
            const woMatch = assertWorkOrderMatchesLocked(rawWorkOrder, lockedOrder);
            if (!woMatch.ok) {
              sendJson(409, {
                ok: false,
                code: woMatch.code,
                error: woMatch.error,
                partitionKey,
                snapshot: sched.getSnapshot(),
              });
              return;
            }
          }
          const rawEpoch =
            typeof bodyObj.dispatchEpoch === 'number' && Number.isInteger(bodyObj.dispatchEpoch) && bodyObj.dispatchEpoch > 0
              ? bodyObj.dispatchEpoch
              : typeof req.headers['x-eda-dispatch-epoch'] === 'string' && /^\d+$/.test(req.headers['x-eda-dispatch-epoch'].trim())
                ? Number(req.headers['x-eda-dispatch-epoch'].trim())
                : undefined;
          try {
            const resultRec = await pcbLayout.previewWithGate({
              scheduler: sched,
              identity,
              moduleId: targetModuleId,
              ...(boardRevision ? { boardRevision } : {}),
              ...(rawEpoch !== undefined && rawEpoch > 0 ? { dispatchEpoch: rawEpoch } : {}),
              body: forwardedBody,
            });
            const gateInfo =
              resultRec.gate && typeof resultRec.gate === 'object'
                ? (resultRec.gate as { dispatchEpoch?: number; boardRevision?: string })
                : undefined;
            if (typeof resultRec.ticket === 'string' && resultRec.ticket) {
              layoutGateTickets.set(resultRec.ticket, {
                partitionKey,
                identity,
                moduleId: targetModuleId,
                dispatchEpoch: gateInfo?.dispatchEpoch,
                boardRevision: gateInfo?.boardRevision ?? boardRevision,
              });
            }
            sendJson(200, {
              ok: resultRec.ok !== undefined ? resultRec.ok : true,
              ...resultRec,
            });
            return;
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            console.warn(`[pcb/layout] gated preview module=${targetModuleId} failed: ${errMsg}`);
            sendJson(isLayoutGateConflictError(errMsg) ? 409 : 400, {
              ok: false,
              error: errMsg,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return;
          }
        }

        const ticketKey = typeof bodyObj.ticket === 'string' ? bodyObj.ticket : '';
        const isConfirmAction = bodyObj.action === 'confirm' || bodyObj.action === 'confirmCombined';
        const revokedGate = ticketKey && isConfirmAction ? revokedLayoutGateTickets.get(ticketKey) : undefined;
        if (revokedGate) {
          sendJson(409, {
            ok: false,
            code: 'ticket_revoked',
            error: `门禁预检拦截：预览票据已因分片 ${revokedGate.partitionKey} ${revokedGate.reason} 失效撤销，未写入`,
            partitionKey: revokedGate.partitionKey,
          });
          return;
        }
        const trackedGate =
          ticketKey && (isConfirmAction || bodyObj.action === 'cancel')
            ? layoutGateTickets.get(ticketKey)
            : undefined;
        if (trackedGate) {
          const forwardedBody = stripGateMeta(bodyObj);
          const sched = pcbGateRegistry.get(trackedGate.identity);
          const effRev = boardRevision ?? trackedGate.boardRevision;
          if (bodyObj.action === 'cancel') {
            const result = await pcbLayout(forwardedBody);
            layoutGateTickets.delete(ticketKey);
            sched?.failLocalLayout(trackedGate.moduleId, 'user_cancelled_layout', {
              ...(effRev ? { boardRevision: effRev } : {}),
              dispatchEpoch: trackedGate.dispatchEpoch,
            });
            sendJson(200, {
              ok: true,
              ...result,
              ...(sched
                ? {
                    gate: {
                      partitionKey: trackedGate.partitionKey,
                      moduleId: trackedGate.moduleId,
                      dispatchEpoch: trackedGate.dispatchEpoch,
                      phase: sched.getSnapshot().phase,
                    },
                  }
                : {}),
            });
            return;
          }
          try {
            const result = await pcbLayout.confirmWithGate({
              scheduler: sched,
              boardRevision: effRev,
              body: forwardedBody,
            });
            layoutGateTickets.delete(ticketKey);
            let completionResult: unknown;
            if (sched && rawDigestPath && bodyObj.autoCompleteDigest !== false) {
              completionResult = sched.completeLocalLayout(trackedGate.moduleId, {
                digestPath: rawDigestPath,
                digestExported: true,
                blockedExitPorts: 0,
                ...(effRev ? { boardRevision: effRev } : {}),
                dispatchEpoch: trackedGate.dispatchEpoch,
              });
            }
            sendJson(200, {
              ok: true,
              ...result,
              ...(sched
                ? {
                    gate: {
                      partitionKey: trackedGate.partitionKey,
                      moduleId: trackedGate.moduleId,
                      dispatchEpoch: trackedGate.dispatchEpoch,
                      phase: sched.getSnapshot().phase,
                      ...(completionResult !== undefined
                        ? { completionResult }
                        : { needsDigestExport: true }),
                    },
                  }
                : {}),
            });
            return;
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            layoutGateTickets.delete(ticketKey);
            const isConflict = isLayoutGateConflictError(errMsg);
            if (!isConflict) {
              sched?.failLocalLayout(trackedGate.moduleId, errMsg, {
                ...(effRev ? { boardRevision: effRev } : {}),
                dispatchEpoch: trackedGate.dispatchEpoch,
              });
            }
            console.warn(`[pcb/layout] gated ${layoutAction} module=${trackedGate.moduleId} failed: ${errMsg}`);
            sendJson(isConflict ? 409 : 400, {
              ok: false,
              error: errMsg,
              partitionKey: trackedGate.partitionKey,
              ...(sched ? { snapshot: sched.getSnapshot() } : {}),
            });
            return;
          }
        }
        if (ticketKey && isConfirmAction) {
          const existingGateCtx = pcbLayout.getTicketGateContext(ticketKey);
          if (existingGateCtx) {
            const sched = existingGateCtx.identity ? pcbGateRegistry.get(existingGateCtx.identity) : undefined;
            const effRev = boardRevision ?? existingGateCtx.boardRevision;
            try {
              const result = await pcbLayout.confirmWithGate({
                scheduler: sched,
                boardRevision: effRev,
                body: stripGateMeta(bodyObj),
              });
              sendJson(200, { ok: true, ...result });
              return;
            } catch (e) {
              const errMsg = e instanceof Error ? e.message : String(e);
              sendJson(isLayoutGateConflictError(errMsg) ? 409 : 400, {
                ok: false,
                error: errMsg,
                partitionKey: existingGateCtx.partitionKey,
                ...(sched ? { snapshot: sched.getSnapshot() } : {}),
              });
              return;
            }
          }
        }

        const result = await pcbLayout(bodyObj);
        if (ticketKey && result && typeof result === 'object' && typeof (result as Record<string, unknown>).ticket === 'string') {
          migrateLayoutGateTicket(ticketKey, String((result as Record<string, unknown>).ticket));
        }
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
        const env = (await getEdaEnvironment(refresh)) as Record<string, unknown>;
        if (isStrictAnonymousHealthCaller()) {
          const cli = env.cli && typeof env.cli === 'object' ? (env.cli as Record<string, unknown>) : undefined;
          sendJson(200, {
            ok: true,
            mode: 'health_summary',
            authenticated: false,
            platform: env.platform ?? process.platform,
            runMode: env.runMode ?? null,
            connected: Boolean(bridge.getContext().connected),
            cli: { available: Boolean(cli?.available) },
          });
          return;
        }
        sendJson(200, env);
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
        if (
          !enforceAgentRbac({
            allowedRoles: mode === 'mutate' ? ['script'] : CANONICAL_AGENT_ROLES,
            body,
            requireIdentityAlways: mode === 'mutate',
          }).ok
        ) {
          return;
        }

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
          const mutateRes = await withReqCanvasLock(async () => {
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
        if (err instanceof CanvasLockCancelledError) return;
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/eda/inspect/') && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: CANONICAL_AGENT_ROLES, body }).ok) {
          return;
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        if (urlPath === '/api/eda/inspect/overview') {
          sendJson(200, await getProjectOverview(bridge));
          return;
        }
        if (urlPath === '/api/eda/inspect/schematic') {
          const result = await withReqCanvasLock(() =>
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
          const options = {
            designators: Array.isArray(body.designators) ? body.designators.map(String) : undefined,
            nets: Array.isArray(body.nets) ? body.nets.map(String) : undefined,
            search: typeof body.search === 'string' ? body.search : undefined,
            detail: body.detail === 'full' ? 'full' as const : 'compact' as const,
            include_neighbors: body.include_neighbors !== false,
            include_auto_nets: body.include_auto_nets === true,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
            refresh: body.refresh === true,
          };
          const target = typeof body.physical_page === 'string' ? body.physical_page.trim() : '';
          const result = target && options.designators?.length
            ? await withReqCanvasLock(async () => {
                const physical = await readPhysicalPinGroups(bridge, target, options.designators!);
                const netlist = await queryNetlist(bridge, { ...options, refresh: true, full_designators: true });
                return { ...netlist, physical };
              })
            : await queryNetlist(bridge, options);
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/inspect/drc') {
          const result = await runDrcCheck(bridge, {
            strict: body.strict === true,
            refresh: body.refresh === true,
            target_page:
              typeof body.target_page === 'string'
                ? body.target_page
                : typeof body.page === 'string'
                  ? body.page
                  : undefined,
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
          const result = await withReqCanvasLock(() =>
            renderSchematicPage(bridge, {
              page: typeof body.page === 'string' ? body.page : undefined,
              ref: typeof body.ref === 'string' ? body.ref : undefined,
              refs: Array.isArray(body.refs)
                ? body.refs.filter((r): r is string => typeof r === 'string')
                : undefined,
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
          const result = await withReqCanvasLock(() =>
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
        if (err instanceof CanvasLockCancelledError) return;
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/electrical-verify' && req.method === 'GET') {
      sendJson(200, {
        ok: true,
        templates: ELECTRICAL_TIER1_TEMPLATES,
        schemas: ELECTRICAL_TEMPLATE_SCHEMAS,
      });
      return;
    }

    if (urlPath === '/api/eda/sch/electrical-verify' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['selection', 'audit', 'general'], body }).ok) {
          return;
        }
        const result = await runElectricalVerify(body as unknown as ElectricalVerifyBatchRequest);
        if (result.validationErrors && result.validationErrors.length > 0) {
          sendJson(400, {
            ...result,
            ok: false,
            error: result.validationErrors.join('; '),
          });
          return;
        }
        const projectDir =
          typeof body.projectDir === 'string' && body.projectDir.trim()
            ? body.projectDir.trim()
            : typeof body.cwd === 'string' && body.cwd.trim()
              ? body.cwd.trim()
              : undefined;
        const taskId =
          typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined;
        const moduleId =
          typeof body.moduleId === 'string' && body.moduleId.trim() ? body.moduleId.trim() : undefined;
        const contentHash =
          typeof body.contentHash === 'string' && body.contentHash.trim()
            ? body.contentHash.trim()
            : typeof body.moduleContentHash === 'string' && body.moduleContentHash.trim()
              ? body.moduleContentHash.trim()
              : undefined;
        const circuitYamlHash =
          typeof body.circuitYamlHash === 'string' && body.circuitYamlHash.trim()
            ? body.circuitYamlHash.trim()
            : undefined;
        const evidenceRecord = recordServerElectricalEvidence({
          report: result,
          ...(projectDir ? { projectDir } : {}),
          ...(taskId ? { taskId } : {}),
          ...(moduleId ? { moduleId } : {}),
          ...(contentHash ? { contentHash, moduleContentHash: contentHash } : {}),
          ...(circuitYamlHash ? { circuitYamlHash } : {}),
        });
        sendJson(200, {
          ...result,
          reportId: evidenceRecord.reportId,
          verifiedAt: evidenceRecord.verifiedAt,
          expiresAt: evidenceRecord.expiresAt,
        });
      } catch (err) {
        sendJson(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/audit' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (
          !enforceAgentRbac({
            allowedRoles: ['audit', 'script', 'orchestrator', 'general'],
            body,
          }).ok
        ) {
          return;
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await withReqCanvasLock(() =>
          auditSchematic(bridge, {
            ...(body as unknown as AuditSchematicInput),
            cwd,
          }),
        );
        sendJson(200, result);
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        const status = err instanceof InvalidJsonBodyError || err instanceof SyntaxError ? 400 : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/tidy' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const tidyRbac = enforceAgentRbac({
          allowedRoles: ['script', 'audit'],
          body,
          requireIdentityAlways: true,
        });
        if (!tidyRbac.ok) {
          return;
        }
        if (tidyRbac.resolved.identity?.role === 'script') {
          const ops = Array.isArray(body.operations) ? body.operations.map((v) => String(v)) : [];
          if (ops.includes('reannotate') || body.reannotate_scope === 'project') {
            sendJson(403, {
              ok: false,
              code: 'role_forbidden_operation',
              error: '权限拦截：脚本施工角色 (script) 仅允许单页几何整修，禁止执行 reannotate 跨页重编号及覆写 circuit.yaml（由 S4 audit 统一负责）',
            });
            return;
          }
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await withReqCanvasLock(() =>
          tidySchematic(bridge, {
            ...(body as unknown as TidySchematicInput),
            cwd,
          }),
        );
        sendJson(200, result);
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/sch/ensure-page' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (
          !enforceAgentRbac({
            allowedRoles: ['orchestrator', 'script', 'audit', 'system'],
            body,
            requireIdentityAlways: true,
            extraAllowedRoles: ['system'],
          }).ok
        ) {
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
        const pageProps =
          body.page_properties && typeof body.page_properties === 'object'
            ? (body.page_properties as Parameters<typeof ensureOrCreateSchematicPage>[2])
            : undefined;
        const result = await withReqCanvasLock(() =>
          ensureOrCreateSchematicPage(bridge, targetPage, pageProps),
        );
        sendJson(200, result);
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/lib/manifest' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const projectDir =
          reqUrl.searchParams.get('project_dir')?.trim() ||
          reqUrl.searchParams.get('cwd')?.trim() ||
          options.workspaceDir;
        if (!projectDir) {
          sendJson(400, { ok: false, error: '缺少 project_dir / cwd（且未找到活动项目目录）' });
          return;
        }
        const manifest = readCustomLibraryManifestSync(projectDir);
        sendJson(200, { ok: true, project_dir: projectDir, manifest });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath === '/api/eda/lib/module-status' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const projectDir =
          reqUrl.searchParams.get('project_dir')?.trim() ||
          reqUrl.searchParams.get('cwd')?.trim() ||
          options.workspaceDir;
        const taskId = reqUrl.searchParams.get('task_id')?.trim() ?? '';
        if (!projectDir || !taskId) {
          sendJson(400, { ok: false, error: '缺少 project_dir / cwd 或 task_id' });
          return;
        }
        const status = await inspectModuleLibraryStatus(projectDir, taskId);
        sendJson(status.ok ? 200 : 400, status);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/eda/lib/') && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const resolveLibProjectDir = (): string => {
          const raw =
            (typeof body.project_dir === 'string' && body.project_dir.trim()) ||
            (typeof body.cwd === 'string' && body.cwd.trim()) ||
            options.workspaceDir;
          return raw;
        };
        if (urlPath === '/api/eda/lib/search-footprint') {
          const readAuth = enforceAgentRbac({
            allowedRoles: ['library', 'selection', 'orchestrator', 'audit', 'general'],
            body,
          });
          if (!readAuth.ok) return;
          if (!(await ensureEdaConnected())) {
            sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口' });
            return;
          }
          const result = await searchLibraryFootprints(bridge, body as unknown as SearchLibraryFootprintsInput);
          sendJson(result.ok ? 200 : 400, result);
          return;
        }
        if (urlPath === '/api/eda/lib/inspect') {
          const readAuth = enforceAgentRbac({
            allowedRoles: ['library', 'selection', 'orchestrator', 'audit', 'general'],
            body,
          });
          if (!readAuth.ok) return;
          if (!(await ensureEdaConnected())) {
            sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口' });
            return;
          }
          const projectDir = resolveLibProjectDir();
          const result = await inspectLibraryItem(bridge, {
            ...(body as unknown as InspectLibraryItemInput),
            ...(projectDir ? { project_dir: projectDir } : {}),
          });
          sendJson(result.ok ? 200 : 400, result);
          return;
        }
        if (urlPath === '/api/eda/lib/build-device') {
          const libAuth = enforceAgentRbac({
            allowedRoles: ['library', 'general'],
            body,
            requireIdentityAlways: true,
          });
          if (!libAuth.ok) return;
          const projectDir = resolveLibProjectDir();
          if (!projectDir) {
            sendJson(400, { ok: false, error: '缺少 project_dir / cwd（且未找到活动项目目录）' });
            return;
          }
          if (!(await ensureEdaConnected())) {
            sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口' });
            return;
          }
          const result = await withReqCanvasLock(() =>
            buildCustomDevice(bridge, projectDir, body as unknown as BuildCustomDeviceInput),
          );
          sendJson(result.ok ? 200 : 400, result);
          return;
        }
        if (urlPath === '/api/eda/lib/complete-module') {
          const libAuth = enforceAgentRbac({
            allowedRoles: ['library', 'general'],
            body,
            requireIdentityAlways: true,
          });
          if (!libAuth.ok) return;
          const projectDir = resolveLibProjectDir();
          if (!projectDir) {
            sendJson(400, { ok: false, error: '缺少 project_dir / cwd（且未找到活动项目目录）' });
            return;
          }
          const result = await completeModuleLibraryBuild(
            projectDir,
            body as unknown as CompleteModuleLibraryBuildInput,
          );
          sendJson(result.ok ? 200 : 400, result);
          return;
        }
        sendJson(404, { ok: false, error: `未知建库接口: ${urlPath}` });
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (urlPath.startsWith('/api/eda/sch/') && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const allowedRoles =
          urlPath === '/api/eda/sch/connect' || urlPath === '/api/eda/sch/edit'
            ? ['script', 'audit']
            : ['script'];
        const schAuth = enforceAgentRbac({
          allowedRoles,
          body,
          requireIdentityAlways: true,
        });
        if (!schAuth.ok) {
          return;
        }
        const effectiveRole =
          schAuth.resolved.identity?.role ??
          (typeof body.role === 'string' && body.role.trim() ? body.role.trim() : 'script');
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，请先打开嘉立创EDA专业版工程窗口（自动走内置 CLI 直连）或在扩展中重连桥接' });
          return;
        }
        if (urlPath === '/api/eda/sch/place') {
          const result = await withReqCanvasLock(() =>
            placeSchematicComponents(bridge, body as unknown as PlaceSchematicInput),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/block-sandbox') {
          // Pure in-memory local block sandbox + PNG preview (0 EasyEDA canvas writes, no lock needed)
          const result = await sandboxSchBlock(body as unknown as SchBlockSandboxInput);
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/block-commit') {
          const result = await withReqCanvasLock(() =>
            commitSchBlockSandbox(bridge, body as unknown as SchBlockCommitInput),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/connect') {
          const result = await withReqCanvasLock(() =>
            connectSchematicNets(bridge, body as unknown as ConnectSchematicInput),
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/edit') {
          const result = await withReqCanvasLock(() =>
            editSchematicPrimitives(bridge, { ...(body as unknown as EditSchematicInput), role: effectiveRole }),
          );
          sendJson(200, result);
          return;
        }
        sendJson(404, { ok: false, error: `未知原理图写入接口: ${urlPath}` });
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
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
        if (urlPath === '/api/knowledge/distilled' && req.method === 'GET') {
          // Read-only browse of the distilled RAG pack (submodules / schemes / project_schemes) for the Pinion panel.
          const sp = reqUrl.searchParams;
          const rawCol = sp.get('collection')?.trim();
          const collection =
            rawCol === 'schemes'
              ? 'schemes'
              : rawCol === 'project_schemes'
                ? 'project_schemes'
                : 'submodules';
          const result = browseDistilledPack({
            collection,
            query: sp.get('query')?.trim() || undefined,
            domain: sp.get('domain')?.trim() || undefined,
            l2Category: sp.get('l2')?.trim() || undefined,
            id: sp.get('id')?.trim() || undefined,
            limit: Number(sp.get('limit') ?? 50) || 50,
            offset: Number(sp.get('offset') ?? 0) || 0,
          });
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (urlPath === '/api/knowledge/modules/seed' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const res = store.seedDefaultModules();
          sendJson(200, { ok: true, ...res, total: store.listModules({ limit: 200 }).length });
          return;
        }
        if (
          req.method === 'POST' &&
          urlPath.startsWith('/api/knowledge/modules/') &&
          urlPath.endsWith('/verify')
        ) {
          const rawMid = urlPath.slice('/api/knowledge/modules/'.length, -'/verify'.length);
          const moduleId = decodeURIComponent(rawMid).trim();
          if (!moduleId || moduleId.includes('/')) {
            sendJson(400, { ok: false, error: '无效的 module_id' });
            return;
          }
          const rawReceipt = (
            body.receipt && typeof body.receipt === 'object' && !Array.isArray(body.receipt)
              ? body.receipt
              : body
          ) as Record<string, unknown>;
          const receiptModuleId =
            typeof rawReceipt.moduleId === 'string' && rawReceipt.moduleId.trim()
              ? rawReceipt.moduleId.trim()
              : moduleId;
          if (receiptModuleId !== moduleId) {
            sendJson(400, {
              ok: false,
              error: `路径 module_id (${moduleId}) 与回执 moduleId (${receiptModuleId}) 不一致`,
            });
            return;
          }
          const store = getSubcircuitStore();
          const result = store.commitVerifiedModule({
            ...(rawReceipt as unknown as VerificationReceipt),
            moduleId,
          });
          if (!result.ok) {
            const status =
              result.reason === 'module_not_found'
                ? 404
                : result.reason === 'content_hash_mismatch' ||
                    result.reason === 'board_evidence_content_hash_mismatch'
                  ? 409
                  : 400;
            sendJson(status, { ...result, module_id: moduleId });
            return;
          }
          const updated = store.getModule(moduleId);
          if (updated) {
            getPartsMemoryService().embedEntityInBackground({
              entityType: 'module',
              entityId: updated.module_id,
              partitionKey: updated.domain,
              contentHash: updated.content_hash,
              docText: buildModuleDocText(updated),
            });
          }
          sendJson(200, {
            ...result,
            module_id: moduleId,
            ...(updated ? { module: updated } : {}),
          });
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
            if (body.source_type !== undefined) {
              const normSrc =
                typeof body.source_type === 'string' ? body.source_type.trim().toLowerCase() : '';
              if (!ALLOWED_MODULE_SOURCE_TYPES.has(normSrc as ModuleSourceType)) {
                sendJson(400, {
                  ok: false,
                  error: `非法 source_type: ${String(body.source_type)}，允许值: ${Array.from(ALLOWED_MODULE_SOURCE_TYPES).join(' | ')}`,
                });
                return;
              }
            }
            if (body.trust_level !== undefined) {
              if (
                typeof body.trust_level !== 'string' ||
                !ALLOWED_MODULE_TRUST_LEVELS.has(body.trust_level as ModuleTrustLevel)
              ) {
                sendJson(400, {
                  ok: false,
                  error: `非法 trust_level: ${String(body.trust_level)}`,
                });
                return;
              }
              if (body.trust_level === 'verified' || body.trust_level === 'board_proven') {
                sendJson(409, {
                  ok: false,
                  error:
                    '禁止无验证回执直接提升至 verified / board_proven，请调用 POST /api/knowledge/modules/:id/verify 提交 VerificationReceipt',
                  code: 'unreceipted_trust_escalation',
                  requested_trust_level: body.trust_level,
                  required_endpoint: `/api/knowledge/modules/${encodeURIComponent(moduleId)}/verify`,
                });
                return;
              }
            }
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
        if (urlPath === '/api/knowledge/schemes/search' && req.method === 'POST') {
          if (
            !enforceAgentRbac({
              allowedRoles: ['orchestrator', 'selection', 'audit', 'pcb_handoff', 'general'],
              body,
            }).ok
          ) {
            return;
          }
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const domain = typeof body.domain === 'string' && body.domain.trim()
            ? (body.domain.trim() as DistilledDomain)
            : undefined;
          const limit = clampKnowledgeLimit(body.limit, 5, MAX_KNOWLEDGE_SEARCH_LIMIT);
          const useHybrid = body.hybrid !== false;
          const packPath = typeof body.pack_path === 'string' && body.pack_path.trim()
            ? body.pack_path.trim()
            : undefined;
          const searchOpts = {
            ...(domain ? { domain } : {}),
            limit,
            ...(packPath ? { packPath } : {}),
          };
          const res = useHybrid
            ? await searchDesignSchemesHybrid(query, searchOpts)
            : searchDesignSchemes(query, searchOpts);
          const includeCompact = body.compact_context === true;
          const includeProjects = body.include_projects !== false;
          const projectLimit = clampKnowledgeLimit(body.project_limit, 2, 6);
          const projRes =
            includeProjects && query
              ? searchProjectSchemes(query, {
                  limit: projectLimit,
                  ...(packPath ? { packPath } : {}),
                })
              : null;
          sendJson(200, {
            ok: true,
            limit,
            max_limit: MAX_KNOWLEDGE_SEARCH_LIMIT,
            ...res,
            ...(projRes && projRes.hits.length > 0 ? { project_schemes: projRes.hits } : {}),
            meta: getDistilledRagPackMeta(packPath),
            ...(includeCompact ? { compact_context: formatCompactRagContext(res.hits) } : {}),
          });
          return;
        }
        if (urlPath === '/api/knowledge/modules/search' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const domain = typeof body.domain === 'string' ? (body.domain as ModuleDomain) : undefined;
          const minTrust = typeof body.min_trust === 'string' ? (body.min_trust as ModuleTrustLevel) : undefined;
          const limit = clampKnowledgeLimit(body.limit, 5, MAX_KNOWLEDGE_SEARCH_LIMIT);
          const includeDistilled = body.include_distilled === true || typeof body.distilled_limit === 'number';
          const distilledLimit = clampKnowledgeLimit(body.distilled_limit, limit, MAX_KNOWLEDGE_SEARCH_LIMIT);
          const distilledDomain =
            typeof body.distilled_domain === 'string' && body.distilled_domain.trim()
              ? (body.distilled_domain.trim() as DistilledDomain)
              : undefined;
          const fetchDistilled = async () => {
            if (!includeDistilled) return undefined;
            const dOpts = {
              ...(distilledDomain ? { domain: distilledDomain } : {}),
              limit: distilledLimit,
            };
            return body.distilled_hybrid === false
              ? searchPairedSubmodules(query, dOpts)
              : await searchPairedSubmodulesHybrid(query, dOpts);
          };

          const ftsHits = store.searchModules({ query, domain, min_trust: minTrust, limit: Math.max(limit * 3, 15) });
          if (!query) {
            const distilled = await fetchDistilled();
            sendJson(200, {
              ok: true,
              limit,
              max_limit: MAX_KNOWLEDGE_SEARCH_LIMIT,
              results: ftsHits.slice(0, limit),
              ...(distilled
                ? {
                    distilled_limit: distilledLimit,
                    distilled_modules: distilled.hits,
                    distilled_total: distilled.totalCandidates,
                  }
                : {}),
            });
            return;
          }
          const corpus = store.listModules({ domain, min_trust: minTrust, limit: 150 });
          const [hybrid, distilled] = await Promise.all([
            getPartsMemoryService().hybridRankEntities({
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
            }),
            fetchDistilled(),
          ]);
          sendJson(200, {
            ok: true,
            limit,
            max_limit: MAX_KNOWLEDGE_SEARCH_LIMIT,
            results: hybrid.results.map((r) => ({
              module: r.item,
              score: r.score,
              match_sources: r.sources,
              ...(r.rerank_score !== undefined ? { rerank_score: r.rerank_score } : {}),
            })),
            reranked: hybrid.reranked,
            ...(hybrid.degraded_reason ? { degraded_reason: hybrid.degraded_reason } : {}),
            ...(distilled
              ? {
                  distilled_limit: distilledLimit,
                  distilled_modules: distilled.hits,
                  distilled_total: distilled.totalCandidates,
                }
              : {}),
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
          const cwdForInst =
            typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
          const mergedExistingRefs = new Set<string>(
            Array.isArray(body.existing_refs) ? body.existing_refs.map((r) => String(r).trim()).filter(Boolean) : [],
          );
          if (cwdForInst) {
            try {
              const wsRefs = await collectWorkspaceExistingRefs(cwdForInst);
              for (const existingRef of wsRefs.ownerByRef.keys()) {
                mergedExistingRefs.add(existingRef);
              }
            } catch {
              // Non-fatal: proceed with caller-provided existing_refs
            }
          }
          const result = await store.instantiateModule(moduleId, {
            ref_block_start: typeof body.ref_block_start === 'number' ? body.ref_block_start : undefined,
            existing_refs: Array.from(mergedExistingRefs),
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
          let normalizedSourceType: ModuleSourceType = 'local';
          if (body.source_type !== undefined) {
            const rawSrc =
              typeof body.source_type === 'string' ? body.source_type.trim().toLowerCase() : '';
            if (!ALLOWED_MODULE_SOURCE_TYPES.has(rawSrc as ModuleSourceType)) {
              sendJson(400, {
                ok: false,
                error: `非法 source_type: ${String(body.source_type)}，允许值: ${Array.from(ALLOWED_MODULE_SOURCE_TYPES).join(' | ')}`,
              });
              return;
            }
            normalizedSourceType = rawSrc as ModuleSourceType;
          }
          let requestedTrust: ModuleTrustLevel = 'candidate';
          if (body.trust_level !== undefined) {
            if (
              typeof body.trust_level !== 'string' ||
              !ALLOWED_MODULE_TRUST_LEVELS.has(body.trust_level as ModuleTrustLevel)
            ) {
              sendJson(400, {
                ok: false,
                error: `非法 trust_level: ${String(body.trust_level)}`,
              });
              return;
            }
            if (body.trust_level === 'verified' || body.trust_level === 'board_proven') {
              sendJson(409, {
                ok: false,
                error:
                  '禁止无验证回执通过 ingest 直接写入 verified / board_proven，请先以 candidate 入库后再调用 POST /api/knowledge/modules/:id/verify 提交 VerificationReceipt',
                code: 'unreceipted_trust_escalation',
                requested_trust_level: body.trust_level,
                required_endpoint: '/api/knowledge/modules/:id/verify',
              });
              return;
            }
            requestedTrust = body.trust_level as ModuleTrustLevel;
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
            trust_level: requestedTrust,
            source_type: normalizedSourceType,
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
          if (stageParam && !isValidLessonStage(stageParam)) {
            sendJson(400, {
              ok: false,
              error: `非法 stage 参数: ${stageParam}，允许值: ${Array.from(VALID_LESSON_STAGES).join(' | ')}`,
            });
            return;
          }
          const stage = stageParam ? (stageParam as LessonStage) : undefined;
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
          !['/api/knowledge/lessons/record', '/api/knowledge/lessons/search', '/api/knowledge/lessons/feedback'].includes(
            urlPath,
          )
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
          const hasExplicitStage =
            body.stage !== undefined && body.stage !== null && String(body.stage).trim() !== '';
          const hasExplicitStages = body.stages !== undefined;
          if (hasExplicitStage && typeof body.stage !== 'string') {
            sendJson(400, { ok: false, error: 'stage 参数必须为字符串' });
            return;
          }
          if (hasExplicitStages && !Array.isArray(body.stages)) {
            sendJson(400, { ok: false, error: 'stages 参数必须为字符串数组' });
            return;
          }
          const stageFilterSet = new Set<LessonStage>();
          const invalidStages: string[] = [];
          let stage: LessonStage | undefined;
          if (hasExplicitStage) {
            const norm = String(body.stage).trim();
            if (isValidLessonStage(norm)) {
              stage = norm;
              stageFilterSet.add(norm);
            } else {
              invalidStages.push(norm);
            }
          }
          let stages: LessonStage[] | undefined;
          if (Array.isArray(body.stages) && body.stages.length > 0) {
            stages = [];
            for (const raw of body.stages) {
              const norm = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
              if (norm && isValidLessonStage(norm)) {
                stages.push(norm);
                stageFilterSet.add(norm);
              } else {
                invalidStages.push(norm || '(empty)');
              }
            }
          }
          if (
            invalidStages.length > 0 ||
            ((hasExplicitStage || (Array.isArray(body.stages) && body.stages.length > 0)) &&
              stageFilterSet.size === 0)
          ) {
            sendJson(400, {
              ok: false,
              error: `非法 stage/stages 参数: ${invalidStages.join(', ') || '(empty)'}，允许值: ${Array.from(VALID_LESSON_STAGES).join(' | ')}`,
              invalid_stages: invalidStages,
            });
            return;
          }
          const kind =
            body.kind === 'guideline' || body.kind === 'pitfall' ? (body.kind as LessonKind) : undefined;
          const LESSON_TRUST_RANK: Record<LessonTrustLevel, number> = {
            candidate: 1,
            verified: 2,
            board_proven: 3,
          };
          const minTrust =
            body.min_trust === 'candidate' ||
            body.min_trust === 'verified' ||
            body.min_trust === 'board_proven'
              ? (body.min_trust as LessonTrustLevel)
              : undefined;
          const injectableOnly = body.injectable_only === true;

          const lessonId = typeof body.lesson_id === 'string' ? body.lesson_id.trim() : '';
          if (lessonId) {
            const found = store.getLesson(lessonId);
            if (!found) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return;
            }
            const nonInjectableReasons: string[] = [];
            if (found.stale) nonInjectableReasons.push('stale');
            if (stageFilterSet.size > 0 && !found.stages.some((s) => stageFilterSet.has(s))) {
              nonInjectableReasons.push('stage_mismatch');
            }
            if (kind && found.kind !== kind) nonInjectableReasons.push('kind_mismatch');
            if (minTrust && LESSON_TRUST_RANK[found.trust_level] < LESSON_TRUST_RANK[minTrust]) {
              nonInjectableReasons.push('below_min_trust');
            }
            const isInjectable = nonInjectableReasons.length === 0;
            // Wave-4C S2 (Reflexion audit): read-only lookup MUST NOT inflate adopted_count
            if (injectableOnly) {
              if (!isInjectable) {
                sendJson(200, {
                  ok: true,
                  lookup_mode: 'injectable_filter',
                  total: 0,
                  lessons: [],
                  filtered_out: {
                    lesson_id: found.lesson_id,
                    stale: found.stale,
                    reasons: nonInjectableReasons,
                  },
                });
                return;
              }
              sendJson(200, {
                ok: true,
                lookup_mode: 'injectable_filter',
                total: 1,
                lessons: [{ ...found, score: 1, injectable: true }],
              });
              return;
            }
            sendJson(200, {
              ok: true,
              lookup_mode: 'detail',
              total: 1,
              lessons: [
                {
                  ...found,
                  score: 1,
                  injectable: isInjectable,
                  ...(nonInjectableReasons.length ? { non_injectable_reasons: nonInjectableReasons } : {}),
                },
              ],
            });
            return;
          }
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const limit =
            typeof body.limit === 'number' && Number.isFinite(body.limit)
              ? Math.max(1, Math.min(15, Math.floor(body.limit)))
              : 5;
          const includeBody = body.include_body !== false;
          const matchesTrust = (l: { trust_level: LessonTrustLevel }) =>
            !minTrust || LESSON_TRUST_RANK[l.trust_level] >= LESSON_TRUST_RANK[minTrust];

          const ftsHits = store
            .searchLessons(query, {
              limit: Math.max(limit * 3, 15),
              stage,
              ...(stages && stages.length > 0 ? { stages } : {}),
              kind,
            })
            .filter((h) => !h.lesson.stale && matchesTrust(h.lesson));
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
            const matchesStage = (l: { stages: LessonStage[] }) =>
              stageFilterSet.size === 0 || l.stages.some((s) => stageFilterSet.has(s));
            if (exact && !exact.stale && matchesStage(exact) && (!kind || exact.kind === kind) && matchesTrust(exact)) {
              finalHits = [{ lesson: exact, score: 1, match_sources: ['exact_id'] }];
            } else {
              const filteredCorpus = store.listLessons(false).filter((l) => {
                if (!matchesStage(l)) return false;
                if (kind && l.kind !== kind) return false;
                if (!matchesTrust(l)) return false;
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

          // Optional cross-project high-frequency recurring pitfalls radar (Apache-2.0 Top-1500)
          const recurringPitfalls =
            query && body.include_recurring_pitfalls !== false && kind !== 'guideline'
              ? (() => {
                  const kinds: string[] = [];
                  if (stageFilterSet.size > 0) {
                    if (stageFilterSet.has('pcb')) kinds.push('pcb_defect', 'review_pitfall');
                    if (stageFilterSet.has('script') || stageFilterSet.has('audit') || stageFilterSet.has('validate')) {
                      kinds.push('sch_defect', 'review_pitfall');
                    }
                  }
                  const pRes = searchRecurringPitfalls(query, {
                    ...(kinds.length > 0 ? { kinds: Array.from(new Set(kinds)) } : {}),
                    limit: 3,
                  });
                  return pRes.hits.length > 0 ? pRes.hits : undefined;
                })()
              : undefined;

          // Wave-4C S2 (Reflexion audit): search results are read-only retrieval, NEVER auto-counted as adopted!
          sendJson(200, {
            ok: true,
            lookup_mode: 'injectable_search',
            total: finalHits.length,
            limit,
            reranked,
            ...(degradedReason ? { degraded_reason: degradedReason } : {}),
            ...(recurringPitfalls ? { recurring_pitfalls: recurringPitfalls } : {}),
            lessons: finalHits.map((h) => ({
              lesson_id: h.lesson.lesson_id,
              kind: h.lesson.kind,
              title: h.lesson.title,
              stages: h.lesson.stages,
              severity: h.lesson.severity,
              pinned: h.lesson.pinned,
              tags: h.lesson.tags,
              trust_level: h.lesson.trust_level,
              injectable: true,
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
        if (urlPath === '/api/knowledge/lessons/feedback' && req.method === 'POST') {
          if (
            !enforceAgentRbac({
              allowedRoles: ['pcb_review', 'audit', 'orchestrator', 'general'],
              body,
            }).ok
          ) {
            return;
          }
          const store = getLessonSkillStore();
          const lessonId = typeof body.lesson_id === 'string' ? body.lesson_id.trim() : '';
          const kind = body.kind === 'adopted' || body.kind === 'injected' ? body.kind : '';
          if (!lessonId || !kind) {
            sendJson(400, { ok: false, error: '缺少必填字段: lesson_id 或 kind (injected|adopted)' });
            return;
          }
          const found = store.getLesson(lessonId);
          if (!found) {
            sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
            return;
          }
          const res = store.recordFeedback(lessonId, kind);
          sendJson(200, { ok: true, lesson_id: lessonId, kind, stale: res.stale });
          return;
        }
        if (urlPath === '/api/knowledge/dispatch-recall' && req.method === 'POST') {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const rawStage = typeof body.stage === 'string' ? body.stage.trim() : '';
          if (body.stage !== undefined && body.stage !== null && rawStage !== '' && !isValidLessonStage(rawStage)) {
            sendJson(400, {
              ok: false,
              error: `非法 stage 参数: ${String(body.stage)}，允许值: ${Array.from(VALID_LESSON_STAGES).join(' | ')}`,
            });
            return;
          }
          const stage = rawStage ? (rawStage as LessonStage) : undefined;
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
        const status =
          err instanceof InvalidJsonBodyError || err instanceof SyntaxError || err instanceof RangeError
            ? 400
            : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if ((urlPath === '/api/web/search' || urlPath === '/api/search/web') && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : undefined;
        const mode =
          rawMode === 'auto' || rawMode === 'module' || rawMode === 'datasheet'
            ? rawMode
            : undefined;
        const result = await unifiedWebSearch({
          query: typeof body.query === 'string' ? body.query : undefined,
          limit: typeof body.limit === 'number' ? body.limit : 5,
          fetch_urls: Array.isArray(body.fetch_urls) ? body.fetch_urls.map(String) : undefined,
          fetch_top: typeof body.fetch_top === 'number' ? body.fetch_top : 0,
          engines: Array.isArray(body.engines) ? body.engines.map(String) : undefined,
          max_content_chars:
            typeof body.max_content_chars === 'number' ? body.max_content_chars : undefined,
          mode,
          cwd,
          bypass_cooldown: body.bypass_cooldown === true,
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
        const taskId = typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id : undefined;
        const taskIds = Array.isArray(body.task_ids) ? body.task_ids.map(String) : undefined;
        const role =
          body.role === 'selection' ||
          body.role === 'script' ||
          body.role === 'orchestrator' ||
          body.role === 'audit'
            ? body.role
            : 'selection';
        type ArtifactInput = Parameters<typeof submitModuleArtifact>[1];
        const result = await submitModuleArtifact(cwd, {
          ...(taskId !== undefined ? { task_id: taskId } : {}),
          ...(taskIds !== undefined ? { task_ids: taskIds } : {}),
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
          ...(body.verification_checks &&
          typeof body.verification_checks === 'object' &&
          !Array.isArray(body.verification_checks)
            ? { verification_checks: body.verification_checks as ArtifactInput['verification_checks'] }
            : {}),
          ...(body.electrical_report &&
          typeof body.electrical_report === 'object' &&
          !Array.isArray(body.electrical_report)
            ? { electrical_report: body.electrical_report as ArtifactInput['electrical_report'] }
            : {}),
          ...(Array.isArray(body.electrical_reports)
            ? { electrical_reports: body.electrical_reports as ArtifactInput['electrical_reports'] }
            : {}),
          ...(Array.isArray(body.lcsc_verified_parts) ||
          (body.lcsc_verified_parts && typeof body.lcsc_verified_parts === 'object')
            ? { lcsc_verified_parts: body.lcsc_verified_parts as ArtifactInput['lcsc_verified_parts'] }
            : {}),
          ...(body.audit_rag_pack &&
          typeof body.audit_rag_pack === 'object' &&
          !Array.isArray(body.audit_rag_pack)
            ? { audit_rag_pack: body.audit_rag_pack as ArtifactInput['audit_rag_pack'] }
            : {}),
          ...(Array.isArray(body.audit_rag_candidates)
            ? { audit_rag_candidates: body.audit_rag_candidates as ArtifactInput['audit_rag_candidates'] }
            : {}),
          ...(body.audit_rag_budget &&
          typeof body.audit_rag_budget === 'object' &&
          !Array.isArray(body.audit_rag_budget)
            ? { audit_rag_budget: body.audit_rag_budget as ArtifactInput['audit_rag_budget'] }
            : {}),
          ...(typeof body.rag_human_confirmed === 'boolean'
            ? { rag_human_confirmed: body.rag_human_confirmed }
            : {}),
          ...(typeof body.rag_confirmed_snapshot_version === 'string'
            ? { rag_confirmed_snapshot_version: body.rag_confirmed_snapshot_version }
            : {}),
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        const status = err instanceof InvalidJsonBodyError || err instanceof SyntaxError ? 400 : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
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
        res.end('The daemon does not serve a UI. Start the console: `bun scripts/launch.mjs` (release) or `bun scripts/launch-pinion.mjs` (repo).');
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

  const cliPortArg = (() => {
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === '--port' && argv[i + 1] !== undefined) return argv[i + 1];
      if (argv[i]?.startsWith('--port=')) return argv[i].slice('--port='.length);
    }
    return undefined;
  })();
  const rawPort =
    cliPortArg !== undefined && cliPortArg !== ''
      ? cliPortArg
      : process.env.EDA_PORT !== undefined && process.env.EDA_PORT !== ''
        ? process.env.EDA_PORT
        : process.env.PORT !== undefined && process.env.PORT !== ''
          ? process.env.PORT
          : undefined;
  const targetPort = rawPort !== undefined ? Number(rawPort) : DEFAULT_PORT_START;
  // Exceed client PCB write HTTP timeout (330 s) so long serial canvas patches never drop mid-flight.
  server.requestTimeout = 360_000;
  const started = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(targetPort, '127.0.0.1', () => resolve(true));
  });
  if (started) {
    const addr = server.address();
    boundPort = typeof addr === 'object' && addr ? addr.port : targetPort;
    const uiUrl = getTargetUiUrl();
    console.log(`[agent-daemon] Listening on http://127.0.0.1:${boundPort} (UI: ${uiUrl})`);
    if (options.autoOpenBrowser) {
      openDefaultBrowser(uiUrl);
    }
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      agentIdentityRegistry.clear();
      try { await bridge.close({ graceMs: 200 }); } catch { /* ignore */ }
      for (const client of uiClients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      uiClients.clear();
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      try { (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try { ownedToolStore?.close(); } catch { /* ignore */ }
      await releaseAllLeases();
    };
    return { port: boundPort, close, controlSecret: agentIdentityRegistry.getControlSecret() };
  }

  agentIdentityRegistry.clear();
  try { await bridge.close({ graceMs: 100 }); } catch { /* ignore */ }
  try { ownedToolStore?.close(); } catch { /* ignore */ }
  await releaseAllLeases();
  throw new Error(`Port ${targetPort} is already in use`);
}
