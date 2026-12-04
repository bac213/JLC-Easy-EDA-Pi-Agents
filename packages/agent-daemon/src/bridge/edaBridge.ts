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

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class EdaBridge {
  private socket: WebSocket | null = null;
  private pending = new Map<string, PendingRpc>();
  private context: EdaContextInfo = {
    connected: false,
    documentType: 'unknown',
  };
  private needsShellUpdate = false;
  private onStateChange: () => void;
  private onOpenBrowser: () => void;

  constructor(onStateChange: () => void, onOpenBrowser: () => void) {
    this.onStateChange = onStateChange;
    this.onOpenBrowser = onOpenBrowser;
  }

  getContext(): EdaContextInfo {
    return { ...this.context };
  }

  getNeedsShellUpdate(): boolean {
    return this.needsShellUpdate;
  }

  attachSocket(ws: WebSocket, uiUrl: string): void {
    this.socket = ws;
    this.context.connected = true;
    this.onStateChange();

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
          this.onStateChange();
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
      if (this.socket === ws) {
        this.socket = null;
        this.context.connected = false;
        this.onStateChange();
      }
    });
  }

  callEda(methodPath: string, args: unknown[] = [], timeoutMs = 15000): Promise<unknown> {
    if (!this.socket || this.socket.readyState !== 1) {
      return Promise.reject(new Error('EasyEDA Pro 扩展桥接未连接'));
    }
    const id = `rpc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const req: EdaRpcRequestMsg = {
      type: 'eda_rpc_request',
      id,
      methodPath,
      args,
      timeoutMs,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`EDA RPC timeout (${timeoutMs}ms): ${methodPath}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.socket!.send(JSON.stringify(req));
    });
  }
}
