import type { WebSocket } from 'ws';
import {
  DAEMON_VERSION,
  EEXT_RELATIVE_PATH,
  SHELL_VERSION,
  type EdaContextInfo,
  type EdaRpcRequestMsg,
  type EextHandshakeAckMsg,
  type EextToDaemonMessage,
} from '@eda-pi/protocol';
import {
  CliMcpTransport,
  parseSessionTitle,
  type CliTransportStatus,
} from './cliTransport.js';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export type BridgeTransportMode = 'auto' | 'cli' | 'ws';

export interface BridgeTransportInfo {
  mode: BridgeTransportMode;
  activeTransport: 'cli' | 'ws' | 'none';
  wsConnected: boolean;
  cli: CliTransportStatus;
}

function resolveTransportMode(): BridgeTransportMode {
  const raw = process.env.EDA_TRANSPORT?.trim().toLowerCase();
  if (raw === 'cli' || raw === 'ws' || raw === 'auto') return raw;
  return 'cli';
}

export class EdaBridge {
  private socket: WebSocket | null = null;
  private sockets = new Set<WebSocket>();
  private pending = new Map<string, PendingRpc>();
  private context: EdaContextInfo = {
    connected: false,
    documentType: 'unknown',
  };
  private needsShellUpdate = false;
  private onStateChange: () => void;
  private onOpenBrowser: () => void;

  private readonly mode: BridgeTransportMode;
  private readonly cli: CliMcpTransport;
  private cliConnected = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private probing: Promise<boolean> | null = null;
  private exitListener: (() => void) | null = null;
  private closed = false;

  constructor(
    onStateChange: () => void,
    onOpenBrowser: () => void,
    options?: { mode?: BridgeTransportMode; cliTransport?: CliMcpTransport },
  ) {
    this.onStateChange = onStateChange;
    this.onOpenBrowser = onOpenBrowser;
    this.mode = options?.mode ?? resolveTransportMode();
    this.cli = options?.cliTransport ?? new CliMcpTransport();
  }

  private isWsConnected(): boolean {
    return Boolean(this.socket && this.socket.readyState === 1);
  }

  private getActiveTransport(): 'cli' | 'ws' | 'none' {
    if (this.mode === 'cli') {
      return this.cliConnected ? 'cli' : 'none';
    }
    if (this.mode === 'ws') {
      return this.isWsConnected() ? 'ws' : 'none';
    }
    // 'auto': prefer CLI whenever active editor session is detected, else fall back to WS
    if (this.cliConnected) return 'cli';
    if (this.isWsConnected()) return 'ws';
    return 'none';
  }

  private refreshConnectedContext(emitIfChanged = true): void {
    const prevConnected = this.context.connected;
    const prevProject = this.context.projectName;
    const prevVer = this.context.edaVersion;

    const active = this.getActiveTransport();
    this.context.connected = active !== 'none';

    if (active === 'cli') {
      const cliStatus = this.cli.getStatus();
      const parsed = parseSessionTitle(cliStatus.sessionTitle ?? undefined);
      if (parsed.projectName) this.context.projectName = parsed.projectName;
      if (cliStatus.version ?? parsed.edaVersion) {
        this.context.edaVersion = cliStatus.version ?? parsed.edaVersion;
      }
      // CLI does not require updating the legacy .eext shell extension
      this.needsShellUpdate = false;
    }

    if (
      emitIfChanged &&
      (prevConnected !== this.context.connected ||
        prevProject !== this.context.projectName ||
        prevVer !== this.context.edaVersion)
    ) {
      this.onStateChange();
    }
  }

  /**
   * Probe EasyEDA Pro CLI once and update bridge state.
   */
  async probeCliNow(forceRefresh = true): Promise<boolean> {
    if (this.mode === 'ws') return false;
    if (!this.cli.isAvailable()) {
      if (this.cliConnected) {
        this.cliConnected = false;
        this.refreshConnectedContext(true);
      }
      return false;
    }
    if (this.probing) return this.probing;
    this.probing = this.cli.probeSession(forceRefresh).then(session => {
      this.cliConnected = Boolean(session?.sessionId);
      this.refreshConnectedContext(true);
      return this.cliConnected;
    }).finally(() => { this.probing = null; });
    return this.probing;
  }

  /**
   * Start lightweight background auto-detection for EasyEDA Pro built-in CLI.
   */
  startCliAutoDetect(intervalMs = 3500): void {
    if (this.mode === 'ws' || this.closed) return;
    if (this.pollTimer) return;
    void this.probeCliNow(true);
    this.pollTimer = setInterval(() => {
      void this.probeCliNow(true);
    }, intervalMs);
    this.pollTimer.unref?.();
    if (!this.exitListener) {
      this.exitListener = () => this.dispose();
      process.once('exit', this.exitListener);
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      this.pending.delete(id);
      item.reject(new Error(reason));
    }
  }

  private detachExitListener(): void {
    if (this.exitListener) {
      process.removeListener('exit', this.exitListener);
      this.exitListener = null;
    }
  }

  /**
   * Synchronous cleanup: stops timers, unbinds process exit listener, rejects pending RPCs,
   * disposes CLI transport, and actively closes all `/ws/eext` sockets (with forced `terminate()` fallback).
   */
  dispose(): void {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.detachExitListener();
    this.rejectAllPending('EdaBridge disposed');
    const allSockets = Array.from(this.sockets);
    if (this.socket && !this.sockets.has(this.socket)) allSockets.push(this.socket);
    this.socket = null;
    this.sockets.clear();
    for (const ws of allSockets) {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(1001, 'daemon shutdown');
          const killTimer = setTimeout(() => {
            try {
              if (ws.readyState !== 3) ws.terminate();
            } catch {
              /* ignore */
            }
          }, 150);
          killTimer.unref?.();
        } else if (ws.readyState === 2) {
          ws.terminate();
        }
      } catch {
        try { ws.terminate(); } catch { /* ignore */ }
      }
    }
    this.cli.dispose();
    this.cliConnected = false;
  }

  /**
   * P1-19: Graceful async shutdown that closes every `/ws/eext` socket and forcefully `terminate()`s
   * any peer that does not finish the closing handshake within `graceMs` (default 200 ms).
   */
  async close(opts: { graceMs?: number } = {}): Promise<void> {
    const graceMs = Math.max(20, Math.min(5000, opts.graceMs ?? 200));
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.detachExitListener();
    this.rejectAllPending('EdaBridge closed');

    const allSockets = Array.from(this.sockets);
    if (this.socket && !this.sockets.has(this.socket)) allSockets.push(this.socket);
    this.socket = null;
    this.sockets.clear();

    await Promise.all(
      allSockets.map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === 3) {
              resolve();
              return;
            }
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              try {
                if (ws.readyState !== 3) ws.terminate();
              } catch {
                /* ignore */
              }
              done();
            }, graceMs);
            timer.unref?.();
            ws.once('close', done);
            ws.once('error', done);
            try {
              ws.close(1001, 'daemon shutdown');
            } catch {
              try { ws.terminate(); } catch { /* ignore */ }
              done();
            }
          }),
      ),
    );

    this.cli.dispose();
    this.cliConnected = false;
  }

  getActiveSocketCount(): number {
    let count = 0;
    for (const ws of this.sockets) {
      if (ws.readyState !== 3) count += 1;
    }
    return count;
  }

  getContext(): EdaContextInfo {
    this.refreshConnectedContext(false);
    return { ...this.context };
  }

  getNeedsShellUpdate(): boolean {
    return this.getActiveTransport() === 'cli' ? false : this.needsShellUpdate;
  }

  getTransportInfo(): BridgeTransportInfo {
    return {
      mode: this.mode,
      activeTransport: this.getActiveTransport(),
      wsConnected: this.isWsConnected(),
      cli: this.cli.getStatus(),
    };
  }

  supportsCli(): boolean {
    return this.getActiveTransport() === 'cli' || (this.mode !== 'ws' && this.cli.isAvailable());
  }

  /**
   * Execute a multi-step async JS snippet inside EasyEDA Pro via built-in CLI (single invoke round-trip).
   */
  async evalScript<T = unknown>(
    code: string,
    args?: Record<string, unknown>,
    timeoutMs = 15000,
  ): Promise<T> {
    if (this.mode === 'ws') {
      throw new Error('evalScript 仅支持 EasyEDA Pro CLI 通道（当前 EDA_TRANSPORT=ws）');
    }
    const res = await this.cli.evalScript<T>(code, args, timeoutMs);
    if (!this.cliConnected) {
      this.cliConnected = true;
      this.refreshConnectedContext(true);
    }
    return res;
  }

  /**
   * Execute a native CLI command via persistent MCP stdio (e.g. 'doctor', 'doc.api', 'doc.format', 'format.validate').
   */
  async callCliCommand(
    commandPath: string,
    input: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<unknown> {
    if (this.mode === 'ws') {
      throw new Error('callCliCommand 仅支持 EasyEDA Pro CLI 通道（当前 EDA_TRANSPORT=ws）');
    }
    return await this.cli.callCliCommand(commandPath, input, timeoutMs);
  }

  attachSocket(ws: WebSocket, uiUrl: string): void {
    if (this.closed) {
      try { ws.close(1001, 'daemon closing'); } catch { /* ignore */ }
      try { ws.terminate(); } catch { /* ignore */ }
      return;
    }
    this.sockets.add(ws);
    this.socket = ws;
    this.refreshConnectedContext(true);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as EextToDaemonMessage;
        if (msg.type === 'handshake') {
          this.context.edaVersion = msg.edaVersion;
          this.context.projectName = msg.projectName;
          this.context.documentType = msg.documentType ?? 'unknown';
          this.context.shellVersion = msg.shellVersion;
          this.needsShellUpdate = msg.shellVersion !== SHELL_VERSION;

          const ack: EextHandshakeAckMsg = {
            type: 'handshake_ack',
            ok: true,
            daemonVersion: DAEMON_VERSION,
            expectedShellVersion: SHELL_VERSION,
            needsShellUpdate: this.needsShellUpdate,
            eextRelativePath: EEXT_RELATIVE_PATH,
            uiUrl,
          };
          ws.send(JSON.stringify(ack));
          this.refreshConnectedContext(true);
          return;
        }

        if (msg.type === 'open_browser') {
          this.onOpenBrowser();
          return;
        }

        if (msg.type === 'eda_context_update') {
          this.context.projectName = msg.projectName;
          this.context.documentType = msg.documentType;
          this.onStateChange();
          return;
        }

        if (msg.type === 'eda_rpc_response') {
          const item = this.pending.get(msg.id);
          if (!item) return;
          clearTimeout(item.timer);
          this.pending.delete(msg.id);
          if (msg.ok) {
            item.resolve(msg.result);
          } else {
            item.reject(new Error(msg.error ?? 'Unknown EDA RPC error'));
          }
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', () => {
      this.sockets.delete(ws);
      if (this.socket === ws) {
        this.socket = null;
        this.refreshConnectedContext(true);
      }
    });
  }

  private callViaWs(methodPath: string, args: unknown[] = [], timeoutMs = 15000): Promise<unknown> {
    if (!this.socket || this.socket.readyState !== 1) {
      return Promise.reject(new Error('EasyEDA Pro 扩展桥接未连接'));
    }
    const id = `rpc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let trimmedEnd = args.length;
    while (trimmedEnd > 0 && args[trimmedEnd - 1] === undefined) {
      trimmedEnd -= 1;
    }
    const req: EdaRpcRequestMsg = {
      type: 'eda_rpc_request',
      id,
      methodPath,
      args: trimmedEnd === args.length ? args : args.slice(0, trimmedEnd),
      timeoutMs,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`EDA RPC timeout (${timeoutMs}ms): ${methodPath}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      this.socket!.send(JSON.stringify(req));
    });
  }

  async callEda(methodPath: string, args: unknown[] = [], timeoutMs = 15000): Promise<unknown> {
    // 1. Explicit WS-only mode
    if (this.mode === 'ws') {
      return await this.callViaWs(methodPath, args, timeoutMs);
    }

    // 2. CLI-first (explicit 'cli' or 'auto' when CLI is connected or WS is absent)
    const shouldTryCli =
      this.mode === 'cli' ||
      this.cliConnected ||
      (!this.isWsConnected() && this.cli.isAvailable());

    if (shouldTryCli) {
      try {
        const res = await this.cli.callEda(methodPath, args, timeoutMs);
        if (!this.cliConnected) {
          this.cliConnected = true;
          this.refreshConnectedContext(true);
        }
        return res;
      } catch (cliErr) {
        // Only fall back to WS in 'auto' mode when WS is actively connected AND error looks like transport/session unavailability
        const msg = cliErr instanceof Error ? cliErr.message : String(cliErr);
        const isTransportErr = /未检测到|未发现活跃|session|bridge|进程断开|EPIPE|ENOENT/i.test(msg);
        if (isTransportErr) {
          this.cliConnected = false;
          this.refreshConnectedContext(true);
          if (this.mode === 'auto' && this.isWsConnected()) {
            return await this.callViaWs(methodPath, args, timeoutMs);
          }
        }
        throw cliErr;
      }
    }

    // 3. Fallback to legacy WebSocket bridge
    return await this.callViaWs(methodPath, args, timeoutMs);
  }
}
