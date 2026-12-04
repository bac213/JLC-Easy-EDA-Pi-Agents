import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createAgentSession,
  SessionManager,
  VERSION as PI_VERSION,
  type AgentSession,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { AgentRole } from '@eda-pi/protocol';

export interface PiRuntimeConfig {
  workspaceDir: string;
  /** Isolated Pi home directory bundled with the release (never collides with global ~/.pi/agent) */
  agentDir: string;
}

export class PiRuntimeManager {
  readonly piVersion = PI_VERSION;
  private config: PiRuntimeConfig;
  private activeSessions = new Map<string, AgentSession>();

  constructor(config: PiRuntimeConfig) {
    this.config = config;
  }

  async ensureAgentDir(): Promise<string> {
    await fs.mkdir(this.config.agentDir, { recursive: true });
    return this.config.agentDir;
  }

  /**
   * Create an isolated Pi AgentSession for a given role (orchestrator / selection / script).
   * Tool access is restricted strictly by role.
   */
  async createRoleSession(params: {
    sessionId: string;
    role: AgentRole;
    customTools?: ToolDefinition[];
  }): Promise<AgentSession> {
    await this.ensureAgentDir();

    const sessionDir = path.join(this.config.workspaceDir, '.eda-agent', 'sessions');
    await fs.mkdir(sessionDir, { recursive: true });

    const sessionManager = SessionManager.create(this.config.workspaceDir, sessionDir);

    // Role-based tool isolation:
    // - orchestrator: custom orchestration tools only (no raw fs write/bash)
    // - selection: read-only workspace tools + search/datasheet/decision custom tools
    // - script: read-only + eda_mutate custom tools
    const noTools = params.role === 'orchestrator' ? ('builtin' as const) : undefined;
    const tools =
      params.role === 'orchestrator'
        ? undefined
        : params.role === 'selection'
          ? ['read', 'grep', 'find', 'ls']
          : ['read', 'ls'];

    const { session } = await createAgentSession({
      cwd: this.config.workspaceDir,
      agentDir: this.config.agentDir,
      sessionManager,
      noTools,
      tools,
      customTools: params.customTools,
    });

    this.activeSessions.set(params.sessionId, session);
    return session;
  }

  getSession(sessionId: string): AgentSession | undefined {
    return this.activeSessions.get(sessionId);
  }

  disposeAll(): void {
    for (const s of this.activeSessions.values()) {
      s.dispose();
    }
    this.activeSessions.clear();
  }
}
