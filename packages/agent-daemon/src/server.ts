import type { DaemonOptions, StartDaemonOptions, CachedProjectsPayload, RequestContext, ServerContext } from './server/types.js';
import { InvalidJsonBodyError, eprj3ReadRoutes, openDefaultBrowser, requestObject, requestString, resolveUiDistDir, serveStaticUi } from './server/httpHelpers.js';
import { createProjectsWorkspaceHelpers } from './server/projectsWorkspace.js';
import { createDefaultRoutePolicyResolver, PCB_REVIEW_READONLY_CLI_TOOLS } from './server/defaultPolicy.js';
import { isStrictAnonymousHealthCaller } from './server/pcbRouteHelpers.js';
import { attachAuditLedgerMiddleware, handleAuditLedgerRoute } from './server/auditMiddleware.js';
import { attachWebSocketServer } from './server/wsServer.js';
import { handlePcbOverviewHandoffRoutes } from './server/routes/pcbOverviewHandoff.js';
import { handlePcbTrialVoxelRoutes } from './server/routes/pcbTrialVoxel.js';
import { handlePcbFloorplanBlocksRoutes } from './server/routes/pcbFloorplanBlocks.js';
import { handlePcbOpsAndToolsRoutes } from './server/routes/pcbOpsAndTools.js';
import { handlePcbGateLayoutRoutes } from './server/routes/pcbGateLayout.js';
import { handlePartsSearchRoutes } from './server/routes/partsSearch.js';
import { handleKnowledgeRoutes } from './server/routes/knowledge.js';
import { handleWorkflowMemoryRoutes } from './server/routes/workflowMemory.js';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebSocket } from 'ws';
import { DAEMON_VERSION, DEFAULT_PORT_START, EEXT_RELATIVE_PATH, SHELL_VERSION, type StateSnapshotMsg } from '@eda-pi/protocol';
import { createPcbLayout, invalidateTicketsForBoard } from './pcb/layoutService.js';
import { piLayoutAgent } from './pcb/piLayoutAgent.js';
import { readPcbBrief, readPcbConstraints } from './pcb/briefStore.js';
import { createPcbPatchService } from './pcb/pcbPatchService.js';
import { createBlockFirstService } from './pcb/blockFirstService.js';
import { createPcbDfmService } from './pcb/pcbDfmService.js';
import { createPcbSimulateService } from './pcb/pcbSimulateService.js';
import { PcbToolLibraryStore } from './tools/toolLibraryStore.js';
import { acquireRustWorkerLease, drainAndShutdownRustWorker, getRustCoreStatus } from './pcb/rustCoreBridge.js';
import { acquireNeuralModelsLease, getNeuralModelStatus, shutdownNeuralModels } from './ml/modelRegistry.js';
import { createChatProposalStore } from './pcb/localStageService.js';
import { EdaBridge } from './bridge/edaBridge.js';
import { createEdaEnvironment } from './bridge/edaEnvironment.js';
import { PiRuntimeManager } from './runtime/piRuntime.js';
import { AgentIdentityRegistry, CANONICAL_AGENT_ROLES, ROLE_PROFILES, readHeaderValue, type CanonicalAgentRole, type ResolvedRequestIdentity } from './runtime/agentIdentity.js';
import { createWorkspaceOpsLedger } from './runtime/opsLedger.js';
import { captureCanvasReplaySnapshot } from './runtime/replaySnapshot.js';
import { TaskGateScheduler } from './scheduler/taskGateScheduler.js';
import { PcbGateSchedulerRegistry, type PcbBoardIdentity } from './scheduler/pcbGateScheduler.js';
import { ELECTRICAL_TEMPLATE_SCHEMAS, ELECTRICAL_TIER1_TEMPLATES, runElectricalVerify, type ElectricalVerifyBatchRequest } from './tools/electricalVerify.js';
import { getDistilledRagPackMeta, resetDistilledRagCache } from './tools/distilledRagPack.js';
import { buildEdaRpcHint, CanvasLockBusyError, CanvasLockCancelledError, clearNetlistCache, createCanvasMutex, ensureOrCreateSchematicPage, ensureTargetSchematicPage, getComponentPins, getProjectOverview, getSchematicPageSummary, queryNetlist, renderSchematicPage, runDrcCheck } from './tools/edaInspectService.js';
import { connectSchematicNets, readPhysicalPinGroups, editSchematicPrimitives, placeSchematicComponents, type ConnectSchematicInput, type EditSchematicInput, type PlaceSchematicInput } from './tools/edaSchematicWriteService.js';
import { commitSchBlockSandbox, sandboxSchBlock, type SchBlockCommitInput, type SchBlockSandboxInput } from './tools/schBlockSandbox.js';
import { auditSchematic, tidySchematic, type AuditSchematicInput, type TidySchematicInput } from './tools/edaAuditTidyService.js';
import { buildCustomDevice, inspectLibraryItem, readCustomLibraryManifestSync, searchLibraryFootprints, type BuildCustomDeviceInput, type InspectLibraryItemInput, type SearchLibraryFootprintsInput } from './tools/edaLibraryBuildService.js';
import { acquireWorkflowResources, closeWorkflowResources, completeModuleLibraryBuild, inspectModuleLibraryStatus, recordServerElectricalEvidence, type CompleteModuleLibraryBuildInput } from './tools/workflowService.js';
import { resetLcscCatalogStore } from './tools/lcscCatalogStore.js';
import { createMigrationService } from './tools/migrationService.js';

export type { DaemonOptions, StartDaemonOptions };
export { openDefaultBrowser };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let activeDaemonInstances = 0;


export async function startDaemon(
  options: DaemonOptions,
): Promise<{ port: number; close: () => Promise<void>; controlSecret: string }> {
  const uiDistDir = await resolveUiDistDir(options.uiDistDir, __dirname);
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
  const opsLedger = createWorkspaceOpsLedger({ defaultWorkspaceDir: options.workspaceDir });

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


  const {
    fetchEdaProjects,
    resolveWorkspaceForProject,
    openInClient,
    workspaceRoutes,
    queryRoutes,
    getProjectsCache,
    clearProjectsCache,
  } = createProjectsWorkspaceHelpers({
    piAgentDir,
    options,
    workspacesRoot,
    getBridge: () => bridge,
    getMigration: () => migration,
  });

  let wasEdaConnected = false;
  const bridge = new EdaBridge(
    () => {
      const nowConnected = bridge.getContext().connected;
      if (nowConnected && !wasEdaConnected) {
        // Pre-warm project list cache immediately on handshake (reuses disk names for speed)
        void fetchEdaProjects(false);
      } else if (!nowConnected) {
        clearProjectsCache();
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
    'pcb_silkscreen',
    'general',
  ] as const;
  const PCB_CONSTRAINTS_READ_ROLES = [
    'orchestrator',
    'audit',
    'pcb_handoff',
    'pcb_floorplan',
    'pcb_layout',
    'pcb_review',
    'pcb_silkscreen',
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
    '/api/eda/audit/ledger',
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
    '/api/eda/replay/snapshot',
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


  const ctx: ServerContext = {
    options,
    uiDistDir,
    piAgentDir,
    piRuntime,
    strictAgentIdentity,
    agentIdentityRegistry,
    opsLedger,
    withCanvasLock,
    scheduler,
    layoutGateTickets,
    revokedLayoutGateTickets,
    pcbGateRegistry,
    broadcastState,
    getTargetUiUrl,
    workspacesRoot,
    fetchEdaProjects,
    bridge,
    resolveWorkspaceForProject,
    pcbLayout,
    pcbPatchService,
    ownedToolStore,
    blockFirst,
    pcbDfmService,
    pcbSimulateService,
    chatProposals,
    getEdaEnvironment,
    migration,
    openInClient,
    workspaceRoutes,
    queryRoutes,
    PUBLIC_READ_ONLY_HEALTH_ENDPOINTS,
    PCB_GATE_STATUS_ROLES,
    PCB_CONSTRAINTS_READ_ROLES,
    PCB_GATE_ACTION_POLICIES,
    AUTHENTICATED_GET_ROUTES,
    READ_ONLY_POST_ROUTES,
    KNOWLEDGE_MODULE_RESERVED_PATHS,
    KNOWLEDGE_LESSON_RESERVED_PATHS,
    PCB_REVIEW_READONLY_CLI_TOOLS,
    ensureEdaConnected,
    resolveToolsRunAllowedRoles: (...args) => resolveToolsRunAllowedRoles(...args),
  };

  const { resolveToolsRunAllowedRoles, resolveDefaultRoutePolicy } = createDefaultRoutePolicyResolver(ctx);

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
    const getCachedJsonBody = (): Record<string, unknown> | undefined =>
      cachedBodyState?.ok ? cachedBodyState.value : undefined;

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
        const currentProj = getProjectsCache()?.data.currentProjectUuid?.trim() || undefined;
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
    const withReqCanvasLock = <T>(
      fn: () => Promise<T>,
      lockOpts?: { operation?: string; acquireTimeoutMs?: number },
    ): Promise<T> =>
      withCanvasLock(fn, {
        isCancelled: isClientDisconnected,
        operation: lockOpts?.operation ?? urlPath,
        ...(lockOpts?.acquireTimeoutMs !== undefined
          ? { acquireTimeoutMs: lockOpts.acquireTimeoutMs }
          : {}),
      });
    const sendCanvasBusy = (err: CanvasLockBusyError) => {
      sendJson(503, {
        ok: false,
        code: err.code,
        holder_operation: err.holderOperation,
        held_for_ms: err.heldForMs,
        queue_depth: err.queueDepth,
        error: err.message,
      });
    };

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
        const rawReworkRefs = body.reworkRefs ?? body.rework_refs;
        const reworkRefs = Array.isArray(rawReworkRefs)
          ? rawReworkRefs.map((s) => String(s ?? '').trim()).filter(Boolean)
          : undefined;
        const rawTtl = body.ttlMs ?? body.ttl_ms;
        const ttlMs = typeof rawTtl === 'number' && Number.isFinite(rawTtl) ? rawTtl : undefined;
        const issued = agentIdentityRegistry.registerSession({
          sessionId,
          role,
          ...(cwd ? { cwd } : {}),
          ...(targetPage ? { targetPage } : {}),
          ...(moduleId ? { moduleId } : {}),
          ...(reworkRefs && reworkRefs.length ? { reworkRefs } : {}),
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

    const reqCtx: RequestContext = {
      req,
      res,
      urlPath,
      readJsonBody,
      getCachedJsonBody,
      resolvePcbBoardIdentity,
      isClientDisconnected,
      withReqCanvasLock,
      sendJson,
      enforceAgentRbac,
    };

    // Preserve opsLedger response audit wrapper & query endpoint
    attachAuditLedgerMiddleware(ctx, reqCtx);
    if (await handleAuditLedgerRoute(ctx, reqCtx)) return;

    // Domain route handlers (extracted to src/server/routes/*)
    if (await handlePcbOverviewHandoffRoutes(ctx, reqCtx)) return;
    if (await handlePcbTrialVoxelRoutes(ctx, reqCtx)) return;
    if (await handlePcbFloorplanBlocksRoutes(ctx, reqCtx)) return;
    if (await handlePcbOpsAndToolsRoutes(ctx, reqCtx)) return;
    if (await handlePcbGateLayoutRoutes(ctx, reqCtx)) return;

    // Workspace/eprj3/query routes + EDA RPC / Inspect / Lib / Sch routes
    // (Kept inline so static RBAC coverage invariants verify the route guards directly.)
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
        if (isStrictAnonymousHealthCaller(ctx, req)) {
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

    if (urlPath === '/api/eda/replay/snapshot' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: CANONICAL_AGENT_ROLES, body }).ok) {
          return;
        }
        if (!(await ensureEdaConnected())) {
          sendJson(503, { ok: false, error: '嘉立创 EDA 尚未连接，无法采集版本无关画布快照' });
          return;
        }
        const edaVer = bridge.getContext().edaVersion ?? null;
        const timeoutMs =
          typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms)
            ? Math.min(120000, Math.max(5000, body.timeout_ms))
            : 30000;
        const snapshot = await captureCanvasReplaySnapshot(bridge, {
          easyedaVersion: edaVer,
          timeoutMs,
        });
        sendJson(200, { ok: true, snapshot });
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
          }, { operation: `eda_mutate:${mutateTargetPage ?? 'active'}`, acquireTimeoutMs: 30_000 });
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
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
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
          const rawReg =
            body.region && typeof body.region === 'object' && !Array.isArray(body.region)
              ? (body.region as Record<string, unknown>)
              : null;
          const regMinX = Number(rawReg?.minX ?? rawReg?.min_x ?? rawReg?.x1);
          const regMinY = Number(rawReg?.minY ?? rawReg?.min_y ?? rawReg?.y1);
          const regMaxX = Number(rawReg?.maxX ?? rawReg?.max_x ?? rawReg?.x2);
          const regMaxY = Number(rawReg?.maxY ?? rawReg?.max_y ?? rawReg?.y2);
          const parsedRegion =
            rawReg &&
            Number.isFinite(regMinX) &&
            Number.isFinite(regMinY) &&
            Number.isFinite(regMaxX) &&
            Number.isFinite(regMaxY)
              ? { minX: regMinX, minY: regMinY, maxX: regMaxX, maxY: regMaxY }
              : undefined;
          const result = await withReqCanvasLock(() =>
            getSchematicPageSummary(bridge, {
              target_page: typeof body.target_page === 'string' ? body.target_page : undefined,
              filter: typeof body.filter === 'string' ? body.filter : undefined,
              include_coords: body.include_coords === true,
              include_wires: typeof body.include_wires === 'boolean' ? body.include_wires : undefined,
              region: parsedRegion,
              near_pin: typeof body.near_pin === 'string' ? body.near_pin : undefined,
              near_radius: typeof body.near_radius === 'number' ? body.near_radius : undefined,
              limit: typeof body.limit === 'number' ? body.limit : undefined,
            }),
            {
              operation: `sch_summary:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
              acquireTimeoutMs: 25_000,
            },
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
              }, { operation: `sch_netlist_physical:${target}`, acquireTimeoutMs: 25_000 })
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
              grid: body.grid !== false,
              restore_tab: body.restore_tab !== false,
              cwd: typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir,
            }),
            {
              operation: `sch_render:${typeof body.page === 'string' && body.page.trim() ? body.page.trim() : 'active'}`,
              acquireTimeoutMs: 30_000,
            },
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
            {
              operation: `sch_pins:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
              acquireTimeoutMs: 25_000,
            },
          );
          sendJson(200, result);
          return;
        }
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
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
          {
            operation: `sch_audit:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
          },
        );
        sendJson(200, result);
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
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
          {
            operation: `sch_tidy:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
          },
        );
        sendJson(200, result);
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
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
          { operation: `sch_ensure_page:${targetPage}`, acquireTimeoutMs: 30_000 },
        );
        sendJson(200, result);
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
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
            { operation: 'lib_build_device' },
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
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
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
            {
              operation: `sch_place:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
              acquireTimeoutMs: 30_000,
            },
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/block-sandbox') {
          // Pure in-memory local block sandbox + PNG preview (0 EasyEDA canvas writes; read-only bridge hydrates live anchors/wires)
          const result = await sandboxSchBlock(body as unknown as SchBlockSandboxInput, bridge);
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/block-commit') {
          const result = await withReqCanvasLock(() =>
            commitSchBlockSandbox(bridge, body as unknown as SchBlockCommitInput),
            {
              operation: `sch_block_commit:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
              acquireTimeoutMs: 30_000,
            },
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/connect') {
          const result = await withReqCanvasLock(() =>
            connectSchematicNets(bridge, body as unknown as ConnectSchematicInput),
            {
              operation: `sch_connect:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
              acquireTimeoutMs: 30_000,
            },
          );
          sendJson(200, result);
          return;
        }
        if (urlPath === '/api/eda/sch/edit') {
          const result = await withReqCanvasLock(() =>
            editSchematicPrimitives(bridge, { ...(body as unknown as EditSchematicInput), role: effectiveRole }),
            {
              operation: `sch_edit:${typeof body.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : 'active'}`,
              acquireTimeoutMs: 30_000,
            },
          );
          sendJson(200, result);
          return;
        }
        sendJson(404, { ok: false, error: `未知原理图写入接口: ${urlPath}` });
      } catch (err) {
        if (err instanceof CanvasLockCancelledError) return;
        if (err instanceof CanvasLockBusyError) {
          sendCanvasBusy(err);
          return;
        }
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (await handlePartsSearchRoutes(ctx, reqCtx)) return;

    if (urlPath === '/api/knowledge/distilled' && req.method === 'GET') {
      if (await handleKnowledgeRoutes(ctx, reqCtx)) return;
    }
    if (await handleKnowledgeRoutes(ctx, reqCtx)) return;

    if (await handleWorkflowMemoryRoutes(ctx, reqCtx)) return;

    if (urlPath.startsWith('/api/')) {
      sendJson(404, { ok: false, error: `Unknown API endpoint: ${urlPath}` });
      return;
    }

    await serveStaticUi(urlPath, uiDistDir, res);
  });

  const wss = attachWebSocketServer({
    server,
    bridge,
    scheduler,
    uiClients,
    getBoundPort: () => boundPort,
    broadcastState,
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
      try { await opsLedger.flushAll(); } catch { /* ignore */ }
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

