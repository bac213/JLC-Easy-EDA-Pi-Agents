import {
  CUSTOM_PROTOCOL_SCHEME,
  DEFAULT_PORT_START,
  PROTOCOL_VERSION,
  SHELL_VERSION,
  type DaemonToEextMessage,
  type EdaRpcRequestMsg,
  type EdaRpcResponseMsg,
  type EextHandshakeMsg,
} from '@eda-pi/protocol';

const BRIDGE_PORT = DEFAULT_PORT_START;
const WS_ID_PREFIX = 'eda-pi-bridge-';
const LAUNCHER_IFRAME_ID = 'eda-pi-agent-launcher';

let activeWsId: string | null = null;
let attemptSeq = 0;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function serializeRpcResult(value: unknown): Promise<unknown> {
  if (value && typeof Blob !== 'undefined' && value instanceof Blob) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    const fileLike = value as Partial<File>;
    return {
      __edaBlob: true,
      ...(typeof fileLike.name === 'string' && fileLike.name ? { name: fileLike.name } : {}),
      mimeType: value.type || 'application/octet-stream',
      size: value.size,
      base64: bytesToBase64(bytes),
    };
  }
  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value);
    return {
      __edaBlob: true,
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
      base64: bytesToBase64(bytes),
    };
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return {
      __edaBlob: true,
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
      base64: bytesToBase64(bytes),
    };
  }
  return value;
}

/**
 * Resolve a dot-separated method path on the global `eda` object and invoke it.
 * Example: methodPath = "pcb_PrimitiveLine.create"
 */
async function executeEdaRpc(req: EdaRpcRequestMsg): Promise<EdaRpcResponseMsg> {
  try {
    const segments = req.methodPath.split('.').filter(Boolean);
    if (segments.length === 0) {
      throw new Error('Empty methodPath');
    }

    let parent: Record<string, unknown> = eda as unknown as Record<string, unknown>;
    for (let i = 0; i < segments.length - 1; i++) {
      const next = parent[segments[i]];
      if (next === null || next === undefined || typeof next !== 'object') {
        throw new Error(`Invalid EDA API namespace: ${segments.slice(0, i + 1).join('.')}`);
      }
      parent = next as Record<string, unknown>;
    }

    const fnName = segments[segments.length - 1];
    const fn = parent[fnName];
    if (typeof fn !== 'function') {
      throw new Error(`EDA API method is not a function: ${req.methodPath}`);
    }

    const rawResult = await (fn as (...args: unknown[]) => unknown).apply(parent, req.args ?? []);
    const result = await serializeRpcResult(rawResult);
    return {
      type: 'eda_rpc_response',
      id: req.id,
      ok: true,
      result,
    };
  } catch (err) {
    return {
      type: 'eda_rpc_response',
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sendToDaemon(wsId: string, payload: unknown): void {
  eda.sys_WebSocket.send(wsId, JSON.stringify(payload));
}

function connectSinglePort(): void {
  const seq = ++attemptSeq;
  const wsId = `${WS_ID_PREFIX}${BRIDGE_PORT}-${seq}`;
  const uri = `ws://127.0.0.1:${BRIDGE_PORT}/ws/eext`;

  eda.sys_WebSocket.register(
    wsId,
    uri,
    async (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as DaemonToEextMessage;
        if (msg.type === 'handshake_ack') {
          activeWsId = wsId;
          if (msg.needsShellUpdate) {
            eda.sys_Message?.showToastMessage?.(
              `Pi Agent 扩展壳有新版本 (${msg.expectedShellVersion})，请在扩展管理器导入 ${msg.eextRelativePath}`,
            );
          }
          return;
        }
        if (msg.type === 'eda_rpc_request') {
          const response = await executeEdaRpc(msg);
          sendToDaemon(wsId, response);
        }
      } catch {
        // Ignore malformed frames
      }
    },
    () => {
      const handshake: EextHandshakeMsg = {
        type: 'handshake',
        shellVersion: SHELL_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        documentType: 'unknown',
      };
      sendToDaemon(wsId, handshake);
    },
  );
}

export function reconnectBridge(): void {
  if (activeWsId) {
    try {
      eda.sys_WebSocket.close?.(activeWsId);
    } catch {
      // ignore
    }
    activeWsId = null;
  }

  try {
    connectSinglePort();
  } catch {
    // Requires "Allow External Interaction" permission in Extension Manager
  }
}

export async function openAgentPanel(): Promise<void> {
  if (activeWsId) {
    try {
      sendToDaemon(activeWsId, { type: 'open_browser' });
      eda.sys_Message?.showToastMessage?.('已在系统默认浏览器打开 EDA Pi Agent');
      return;
    } catch {
      activeWsId = null;
    }
  }

  const protocolUrl = `${CUSTOM_PROTOCOL_SCHEME}://start?port=${BRIDGE_PORT}`;
  let launchedDirectly = false;
  try {
    if (typeof eda.sys_Window?.open === 'function') {
      await eda.sys_Window.open(protocolUrl);
      launchedDirectly = true;
    }
  } catch {
    launchedDirectly = false;
  }

  if (!launchedDirectly) {
    // Auto-trigger protocol without requiring a manual button click, then auto-close
    await eda.sys_IFrame.openIFrame('/iframe/index.html', 260, 96, LAUNCHER_IFRAME_ID, {
      title: '正在拉起 Pi Agent...',
      maximizeButton: false,
      minimizeButton: false,
      grayscaleMask: false,
    });
  }

  // Auto-reconnect once the local daemon finishes booting
  setTimeout(() => {
    if (!activeWsId) reconnectBridge();
  }, 1500);
  setTimeout(() => {
    if (!activeWsId) reconnectBridge();
  }, 3500);
}

// Entry hook called by EasyEDA Pro on extension activation
export function activate(): void {
  reconnectBridge();
}
