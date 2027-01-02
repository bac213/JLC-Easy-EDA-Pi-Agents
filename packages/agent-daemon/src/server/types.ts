import type http from 'node:http';
import type { PcbBrief, StateSnapshotMsg } from '@eda-pi/protocol';
import type { EdaBridge } from '../bridge/edaBridge.js';
import type { createEdaEnvironment } from '../bridge/edaEnvironment.js';
import type { PiRuntimeManager } from '../runtime/piRuntime.js';
import type { AgentIdentityRegistry, ResolvedRequestIdentity } from '../runtime/agentIdentity.js';
import type { createWorkspaceOpsLedger } from '../runtime/opsLedger.js';
import type { TaskGateScheduler } from '../scheduler/taskGateScheduler.js';
import type { PcbBoardIdentity, PcbGateSchedulerRegistry } from '../scheduler/pcbGateScheduler.js';
import type { createPcbLayout } from '../pcb/layoutService.js';
import type { createPcbPatchService } from '../pcb/pcbPatchService.js';
import type { createBlockFirstService } from '../pcb/blockFirstService.js';
import type { createPcbDfmService } from '../pcb/pcbDfmService.js';
import type { createPcbSimulateService } from '../pcb/pcbSimulateService.js';
import type { createChatProposalStore } from '../pcb/localStageService.js';
import type { PcbToolLibraryStore } from '../tools/toolLibraryStore.js';
import type { createMigrationService } from '../tools/migrationService.js';
import type { createCanvasMutex } from '../tools/edaInspectService.js';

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

export type EdaTeamCategory = 'personal' | 'my_team' | 'joined';

export interface CachedProjectsPayload {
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

export type DefaultRoutePolicy = {
  allowedRoles: readonly string[];
  requireIdentityAlways?: boolean;
  allowPublicHealth?: boolean;
  skipAuth?: boolean;
  extraAllowedRoles?: readonly string[];
  checkModuleScope?: boolean;
  ticket?: string;
};

export interface LayoutGateTicketEntry {
  partitionKey: string;
  identity: PcbBoardIdentity;
  moduleId: string;
  dispatchEpoch?: number;
  boardRevision?: string;
}

export interface RevokedLayoutGateTicketEntry {
  partitionKey: string;
  moduleId: string;
  reason: string;
  revokedAt: number;
}

export interface EnforceAgentRbacParams {
  allowedRoles: readonly string[];
  body?: Record<string, unknown>;
  query?: URLSearchParams;
  ticket?: string;
  extraModuleId?: string;
  extraDispatchEpoch?: number;
  requireIdentityAlways?: boolean;
  extraAllowedRoles?: readonly string[];
  checkModuleScope?: boolean;
}

export type EnforceAgentRbacResult =
  | { ok: true; resolved: Extract<ResolvedRequestIdentity, { ok: true }> }
  | { ok: false };

export interface ServerContext {
  options: DaemonOptions;
  uiDistDir: string;
  piAgentDir: string;
  piRuntime: PiRuntimeManager;
  strictAgentIdentity: boolean;
  agentIdentityRegistry: AgentIdentityRegistry;
  opsLedger: ReturnType<typeof createWorkspaceOpsLedger>;
  withCanvasLock: ReturnType<typeof createCanvasMutex>;
  scheduler: TaskGateScheduler;
  layoutGateTickets: Map<string, LayoutGateTicketEntry>;
  revokedLayoutGateTickets: Map<string, RevokedLayoutGateTicketEntry>;
  pcbGateRegistry: PcbGateSchedulerRegistry;
  broadcastState: () => void;
  getTargetUiUrl: () => string;
  workspacesRoot: string;
  fetchEdaProjects: (force?: boolean) => Promise<CachedProjectsPayload>;
  bridge: EdaBridge;
  resolveWorkspaceForProject: (projectUuid?: string) => string | null;
  pcbLayout: ReturnType<typeof createPcbLayout>;
  pcbPatchService: ReturnType<typeof createPcbPatchService>;
  ownedToolStore: PcbToolLibraryStore;
  blockFirst: ReturnType<typeof createBlockFirstService>;
  pcbDfmService: ReturnType<typeof createPcbDfmService>;
  pcbSimulateService: ReturnType<typeof createPcbSimulateService>;
  chatProposals: ReturnType<typeof createChatProposalStore>;
  getEdaEnvironment: ReturnType<typeof createEdaEnvironment>;
  migration: ReturnType<typeof createMigrationService>;
  openInClient: (dir: string) => Promise<string | undefined>;
  workspaceRoutes: Map<string, (body: Record<string, unknown>) => Promise<object>>;
  queryRoutes: Map<string, (query: URLSearchParams) => Promise<object>>;
  PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: Set<string>;
  PCB_GATE_STATUS_ROLES: readonly string[];
  PCB_CONSTRAINTS_READ_ROLES: readonly string[];
  PCB_GATE_ACTION_POLICIES: Record<string, { allowedRoles: readonly string[]; checkModuleScope?: boolean }>;
  AUTHENTICATED_GET_ROUTES: Set<string>;
  READ_ONLY_POST_ROUTES: Set<string>;
  KNOWLEDGE_MODULE_RESERVED_PATHS: Set<string>;
  KNOWLEDGE_LESSON_RESERVED_PATHS: Set<string>;
  PCB_REVIEW_READONLY_CLI_TOOLS: Set<string>;
  ensureEdaConnected: () => Promise<boolean>;
  resolveToolsRunAllowedRoles: (body: Record<string, unknown> | undefined) => readonly string[];
}

export interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  urlPath: string;
  readJsonBody: () => Promise<Record<string, unknown>>;
  getCachedJsonBody: () => Record<string, unknown> | undefined;
  resolvePcbBoardIdentity: (
    bodyObj?: Record<string, unknown>,
    query?: URLSearchParams,
    fallbackSceneTarget?: { project?: string; pcb?: string } | null,
  ) => PcbBoardIdentity;
  isClientDisconnected: () => boolean;
  withReqCanvasLock: <T>(
    fn: () => Promise<T>,
    opts?: { operation?: string; acquireTimeoutMs?: number },
  ) => Promise<T>;
  sendJson: (status: number, body: unknown) => void;
  enforceAgentRbac: (params: EnforceAgentRbacParams) => EnforceAgentRbacResult;
}

export type { StateSnapshotMsg };
