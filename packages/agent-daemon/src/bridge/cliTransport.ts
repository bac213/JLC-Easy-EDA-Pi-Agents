import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface DetectedCliInfo {
  executable: string;
  edition: 'lceda-pro' | 'easyeda-pro';
}

export interface CliSessionInfo {
  sessionId: string;
  renderId?: number;
  status?: string;
  headless?: boolean;
  origin?: string;
  path?: string | null;
  title?: string;
}

export interface CliTransportStatus {
  available: boolean;
  connected: boolean;
  executable: string | null;
  edition: 'lceda-pro' | 'easyeda-pro' | null;
  version: string | null;
  sessionId: string | null;
  sessionOrigin: string | null;
  sessionTitle: string | null;
  projectName: string | null;
  lastError: string | null;
}

interface PendingJsonRpc {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const EDA_UNDEFINED_SENTINEL = { __edaUndefined: true } as const;

/**
 * Prepare RPC argument arrays for JSON-RPC transport without silently turning
 * `undefined` slots into `null` (which breaks JS default parameters inside
 * EasyEDA Pro, e.g. `lib_Device.search(key, undefined, ...)` -> `path 错误: null`).
 * - Trailing `undefined` slots are trimmed cleanly.
 * - Interior `undefined` slots are encoded with `{ __edaUndefined: true }` and
 *   restored to real `undefined` inside `CALL_EDA*_WRAPPER_CODE` before `fn.apply`.
 */
/**
 * Compute the effective timeout (ms) for a coalesced CLI micro-batch.
 * - Parallel read-only batches keep the base `maxTimeout`.
 * - Sequential write batches (`sequential: true`) scale linearly with `batch.length`
 *   so 10~25 sequential EDA mutations are never torn mid-flight at 15s (capped at 120s).
 */
export function computeBatchInvokeTimeoutMs(
  batchTimeouts: number[],
  hasWrite: boolean,
  minBaseMs = 15_000,
  perWriteItemMs = 4_000,
  maxWriteCapMs = 120_000,
): number {
  const maxTimeout = batchTimeouts.reduce(
    (acc, t) => Math.max(acc, Number.isFinite(t) ? t : 0),
    minBaseMs,
  );
  if (!hasWrite) return maxTimeout;
  return Math.min(maxWriteCapMs, Math.max(maxTimeout, batchTimeouts.length * perWriteItemMs));
}

export function encodeRpcArgs(args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) {
    end -= 1;
  }
  const encoded: unknown[] = new Array(end);
  for (let i = 0; i < end; i++) {
    encoded[i] = args[i] === undefined ? EDA_UNDEFINED_SENTINEL : args[i];
  }
  return encoded;
}

const CALL_EDA_WRAPPER_CODE = `
const payload = (__CLI__ && __CLI__.args) || {};
const methodPath = String(payload.methodPath || '');
const rawArgs = Array.isArray(payload.args) ? payload.args : [];
const args = rawArgs.map((v) =>
  v && typeof v === 'object' && v.__edaUndefined === true ? undefined : v
);
const segments = methodPath.split('.').filter(Boolean);
if (segments.length === 0) throw new Error('Empty methodPath');

let parent = eda;
for (let i = 0; i < segments.length - 1; i++) {
  const next = parent[segments[i]];
  if (next === null || next === undefined || typeof next !== 'object') {
    throw new Error('Invalid EDA API namespace: ' + segments.slice(0, i + 1).join('.'));
  }
  parent = next;
}
const fnName = segments[segments.length - 1];
const fn = parent[fnName];
if (typeof fn !== 'function') {
  throw new Error('EDA API method is not a function: ' + methodPath);
}

const rawResult = await fn.apply(parent, args);

const toB64 = (bytes) => {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

const serialize = async (val) => {
  if (val && typeof Blob !== 'undefined' && val instanceof Blob) {
    const bytes = new Uint8Array(await val.arrayBuffer());
    return {
      __edaBlob: true,
      ...(typeof val.name === 'string' && val.name ? { name: val.name } : {}),
      mimeType: val.type || 'application/octet-stream',
      size: val.size,
      base64: toB64(bytes),
    };
  }
  if (val instanceof ArrayBuffer) {
    const bytes = new Uint8Array(val);
    return {
      __edaBlob: true,
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
      base64: toB64(bytes),
    };
  }
  if (ArrayBuffer.isView(val)) {
    const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    return {
      __edaBlob: true,
      mimeType: 'application/octet-stream',
      size: bytes.byteLength,
      base64: toB64(bytes),
    };
  }
  if (
    val &&
    typeof val === 'object' &&
    val.ok === true &&
    val.value &&
    typeof Blob !== 'undefined' &&
    val.value instanceof Blob
  ) {
    return {
      ...val,
      value: await serialize(val.value),
    };
  }
  return val;
};

return await serialize(rawResult);
`;

const WRITE_METHOD_HINT_RE =
  /(^|\.)(create|delete|remove|modify|set|add|place|update|clear|move|rotate|paste|import|save|undo|redo|open|close|run|replace)/i;

const CALL_EDA_BATCH_WRAPPER_CODE = `
const payload = (__CLI__ && __CLI__.args) || {};
const calls = Array.isArray(payload.calls) ? payload.calls : [];
const sequential = Boolean(payload.sequential);

const toB64 = (bytes) => {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

const serialize = async (val) => {
  if (val && typeof Blob !== 'undefined' && val instanceof Blob) {
    const bytes = new Uint8Array(await val.arrayBuffer());
    return {
      __edaBlob: true,
      ...(typeof val.name === 'string' && val.name ? { name: val.name } : {}),
      mimeType: val.type || 'application/octet-stream',
      size: val.size,
      base64: toB64(bytes),
    };
  }
  if (val instanceof ArrayBuffer) {
    const bytes = new Uint8Array(val);
    return { __edaBlob: true, mimeType: 'application/octet-stream', size: bytes.byteLength, base64: toB64(bytes) };
  }
  if (ArrayBuffer.isView(val)) {
    const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    return { __edaBlob: true, mimeType: 'application/octet-stream', size: bytes.byteLength, base64: toB64(bytes) };
  }
  if (val && typeof val === 'object' && val.ok === true && val.value && typeof Blob !== 'undefined' && val.value instanceof Blob) {
    return { ...val, value: await serialize(val.value) };
  }
  return val;
};

const runOne = async (item) => {
  try {
    const methodPath = String((item && item.methodPath) || '');
    const rawArgs = Array.isArray(item && item.args) ? item.args : [];
    const args = rawArgs.map((v) =>
      v && typeof v === 'object' && v.__edaUndefined === true ? undefined : v
    );
    const segments = methodPath.split('.').filter(Boolean);
    if (segments.length === 0) throw new Error('Empty methodPath');
    let parent = eda;
    for (let i = 0; i < segments.length - 1; i++) {
      const next = parent[segments[i]];
      if (next === null || next === undefined || typeof next !== 'object') {
        throw new Error('Invalid EDA API namespace: ' + segments.slice(0, i + 1).join('.'));
      }
      parent = next;
    }
    const fnName = segments[segments.length - 1];
    const fn = parent[fnName];
    if (typeof fn !== 'function') {
      throw new Error('EDA API method is not a function: ' + methodPath);
    }
    const raw = await fn.apply(parent, args);
    return { ok: true, value: await serialize(raw) };
  } catch (err) {
    return { ok: false, error: err && err.message ? String(err.message) : String(err) };
  }
};

if (sequential) {
  const out = [];
  for (const c of calls) out.push(await runOne(c));
  return out;
}
return await Promise.all(calls.map(runOne));
`;

interface QueuedEdaCall {
  methodPath: string;
  args: unknown[];
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

function inferEdition(exePath: string): 'lceda-pro' | 'easyeda-pro' {
  const base = path.basename(exePath).toLowerCase();
  return base.includes('easyeda') ? 'easyeda-pro' : 'lceda-pro';
}

function whichExecutable(name: string): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const res = spawnSync(cmd, [name], { encoding: 'utf8', timeout: 2500, windowsHide: true });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && fs.existsSync(s));
      if (first) return first;
    }
  } catch {
    // ignore
  }
  return null;
}

export function detectEasyEdaCli(): DetectedCliInfo | null {
  const explicit = process.env.EDA_CLI_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) {
    return { executable: explicit, edition: inferEdition(explicit) };
  }

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? '';
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    candidates.push(
      path.join(programFiles, 'lceda-pro', 'lceda-pro.exe'),
      path.join(programFiles, 'easyeda-pro', 'easyeda-pro.exe'),
      'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
      'C:\\Program Files\\easyeda-pro\\easyeda-pro.exe',
      'D:\\Program Files\\lceda-pro\\lceda-pro.exe',
      'D:\\Program Files\\easyeda-pro\\easyeda-pro.exe',
    );
    if (localAppData) {
      candidates.push(
        path.join(localAppData, 'Programs', 'lceda-pro', 'lceda-pro.exe'),
        path.join(localAppData, 'Programs', 'easyeda-pro', 'easyeda-pro.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/JLCEDA Pro.app/Contents/MacOS/lceda-pro',
      '/Applications/EasyEDA Pro.app/Contents/MacOS/easyeda-pro',
    );
  } else {
    candidates.push(
      '/opt/lceda-pro/lceda-pro',
      '/opt/easyeda-pro/easyeda-pro',
      '/usr/local/bin/lceda-pro',
      '/usr/local/bin/easyeda-pro',
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return { executable: c, edition: inferEdition(c) };
    }
  }

  for (const name of ['lceda-pro', 'easyeda-pro']) {
    const found = whichExecutable(name);
    if (found) {
      return { executable: found, edition: inferEdition(found) };
    }
  }

  return null;
}

export function parseSessionTitle(title?: string): { projectName?: string; edaVersion?: string } {
  if (!title) return {};
  const trimmed = title.trim();
  const verMatch = /\bV?(\d+\.\d+\.\d+(?:\.[0-9a-f]+)?)\b/i.exec(trimmed);
  const edaVersion = verMatch?.[1];
  const pipeIdx = trimmed.indexOf('|');
  const rawName = pipeIdx > 0 ? trimmed.slice(0, pipeIdx).trim() : undefined;
  const projectName =
    rawName && !/^(嘉立创EDA|EasyEDA|JLCEDA|首页|Start|Home)/i.test(rawName) ? rawName : undefined;
  return { projectName, edaVersion };
}

export class CliMcpTransport {
  private detected: DetectedCliInfo | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private nextRpcId = 1;
  private pending = new Map<number, PendingJsonRpc>();
  private callToolName: string | null = null;
  private serverVersion: string | null = null;
  private startingPromise: Promise<void> | null = null;
  private cachedSession: CliSessionInfo | null = null;
  /** Short-TTL blacklist of sessions that recently returned SESSION_DEAD so stale session.list entries aren't hammered repeatedly. */
  private deadSessions = new Map<string, number>();
  private lastError: string | null = null;
  private disposed = false;
  private microBatch: QueuedEdaCall[] = [];
  private microBatchScheduled = false;
  private invokeChain: Promise<unknown> = Promise.resolve();

  constructor(explicitCli?: DetectedCliInfo | null) {
    this.detected = explicitCli !== undefined ? explicitCli : detectEasyEdaCli();
  }

  isAvailable(): boolean {
    if (!this.detected) {
      this.detected = detectEasyEdaCli();
    }
    return this.detected !== null;
  }

  getStatus(): CliTransportStatus {
    const parsed = parseSessionTitle(this.cachedSession?.title);
    return {
      available: this.detected !== null,
      connected: Boolean(this.child && !this.child.killed && this.cachedSession?.sessionId),
      executable: this.detected?.executable ?? null,
      edition: this.detected?.edition ?? null,
      version: this.serverVersion ?? parsed.edaVersion ?? null,
      sessionId: this.cachedSession?.sessionId ?? null,
      sessionOrigin: this.cachedSession?.origin ?? null,
      sessionTitle: this.cachedSession?.title ?? null,
      projectName: parsed.projectName ?? null,
      lastError: this.lastError,
    };
  }

  private cleanupProcess(reason: string): void {
    const child = this.child;
    this.child = null;
    this.callToolName = null;
    this.stdoutBuf = '';
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(new Error(`EasyEDA CLI MCP 进程断开: ${reason}`));
      this.pending.delete(id);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cachedSession = null;
    this.deadSessions.clear();
    this.cleanupProcess('disposed');
  }

  private markSessionDead(sessionId: string): void {
    if (!sessionId) return;
    const now = Date.now();
    for (const [k, exp] of this.deadSessions.entries()) {
      if (exp <= now) this.deadSessions.delete(k);
    }
    // A SESSION_DEAD ("render is gone; create a new session") Electron renderer UUID never resurrects.
    // Keep it quarantined for 30 minutes (instead of 15s) so stale zombies in session.list never hijack writes.
    this.deadSessions.set(sessionId, now + 30 * 60 * 1000);
  }

  private isSessionDeadMarked(sessionId: string): boolean {
    const exp = this.deadSessions.get(sessionId);
    if (exp === undefined) return false;
    if (exp <= Date.now()) {
      this.deadSessions.delete(sessionId);
      return false;
    }
    return true;
  }

  private sendJsonRpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.child || this.child.killed) {
      return Promise.reject(new Error('EasyEDA CLI MCP 进程未运行'));
    }
    const id = this.nextRpcId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`EasyEDA CLI MCP timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error('CliMcpTransport 已释放');
    }
    if (this.child && !this.child.killed && this.callToolName) {
      return;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    const startTask = (async () => {
      if (!this.detected) {
        this.detected = detectEasyEdaCli();
      }
      if (!this.detected) {
        throw new Error('未检测到嘉立创EDA专业版 CLI (lceda-pro / easyeda-pro v4.1.70+)');
      }

      this.cleanupProcess('restarting');
      const child = spawn(this.detected.executable, ['--mcp', 'stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;

      child.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = typeof msg.id === 'number' ? msg.id : undefined;
            if (id !== undefined && this.pending.has(id)) {
              const w = this.pending.get(id)!;
              this.pending.delete(id);
              clearTimeout(w.timer);
              w.resolve(msg);
            }
          } catch {
            // ignore non-JSON diagnostic lines
          }
        }
      });

      child.on('error', (err) => {
        this.lastError = err.message;
        if (this.child === child) {
          this.cleanupProcess(err.message);
        }
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.cleanupProcess(`exit code=${code ?? 'null'} signal=${signal ?? 'null'}`);
        }
      });

      const initRes = await this.sendJsonRpc(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'eda-agent-daemon', version: '1.0.0' },
        },
        12000,
      );
      const resultObj = (initRes.result ?? {}) as Record<string, unknown>;
      const serverInfo = (resultObj.serverInfo ?? {}) as Record<string, unknown>;
      if (typeof serverInfo.version === 'string') {
        this.serverVersion = serverInfo.version;
      }

      // Notify initialized
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      } catch {
        // ignore
      }

      const toolsRes = await this.sendJsonRpc('tools/list', {}, 8000);
      const toolsResult = (toolsRes.result ?? {}) as Record<string, unknown>;
      const tools = Array.isArray(toolsResult.tools) ? (toolsResult.tools as Array<Record<string, unknown>>) : [];
      const callTool = tools.find((t) => typeof t.name === 'string' && t.name.endsWith('.call'));
      if (!callTool || typeof callTool.name !== 'string') {
        throw new Error('EasyEDA CLI MCP server 未暴露 *.call 工具');
      }
      this.callToolName = callTool.name;
      this.lastError = null;
    })();

    this.startingPromise = startTask;
    try {
      await startTask;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.cleanupProcess(this.lastError);
      throw err;
    } finally {
      if (this.startingPromise === startTask) {
        this.startingPromise = null;
      }
    }
  }

  /**
   * Call any CLI command via persistent MCP stdio (e.g. 'doctor', 'session.list', 'invoke', 'doc.api').
   */
  async callCliCommand(
    commandPath: string,
    input: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<unknown> {
    await this.ensureStarted();
    const res = await this.sendJsonRpc(
      'tools/call',
      {
        name: this.callToolName,
        arguments: {
          path: commandPath,
          input,
        },
      },
      timeoutMs + 3000,
    );

    if (res.error && typeof res.error === 'object') {
      const errObj = res.error as Record<string, unknown>;
      throw new Error(String(errObj.message ?? `CLI MCP RPC error (${commandPath})`));
    }

    const resultObj = (res.result ?? {}) as Record<string, unknown>;
    const content = Array.isArray(resultObj.content) ? (resultObj.content as Array<Record<string, unknown>>) : [];
    const text = content
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => String(c.text))
      .join('\n')
      .trim();

    if (!text) {
      if (resultObj.isError) {
        throw new Error(`EasyEDA CLI command failed (${commandPath}): empty error body`);
      }
      return undefined;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (resultObj.isError) {
        throw new Error(`EasyEDA CLI command failed (${commandPath}): ${text.slice(0, 300)}`);
      }
      return text;
    }

    if (parsed.ok === false || resultObj.isError === true) {
      const errField = parsed.error as Record<string, unknown> | string | undefined;
      const errMsg =
        typeof errField === 'string'
          ? errField
          : errField && typeof errField === 'object'
            ? `${errField.code ? `[${String(errField.code)}] ` : ''}${String(errField.message ?? JSON.stringify(errField))}`
            : text.slice(0, 300);
      throw new Error(errMsg);
    }

    if ('data' in parsed) return parsed.data;
    if ('value' in parsed) return parsed.value;
    return parsed;
  }

  /**
   * Discover & cache active EasyEDA Pro editor session (prefers user-opened GUI window).
   */
  async probeSession(forceRefresh = false): Promise<CliSessionInfo | null> {
    if (
      !forceRefresh &&
      this.cachedSession?.sessionId &&
      !this.isSessionDeadMarked(this.cachedSession.sessionId)
    ) {
      return this.cachedSession;
    }
    try {
      const raw = await this.callCliCommand('session.list', {}, 6000);
      const list = Array.isArray(raw) ? (raw as CliSessionInfo[]) : [];
      const nonDead = list.filter((s) => s && typeof s.sessionId === 'string' && s.status !== 'dead');
      const alive = nonDead.filter((s) => !this.isSessionDeadMarked(s.sessionId));
      // Prefer the newest alive session (reverse order) so newly opened tabs win over stale older entries.
      const aliveNewestFirst = [...alive].reverse();
      const preferred =
        aliveNewestFirst.find((s) => s.origin === 'user') ??
        aliveNewestFirst.find((s) => !s.headless) ??
        aliveNewestFirst[0] ??
        null;
      this.cachedSession = preferred;
      if (preferred) {
        this.lastError = null;
      } else if (nonDead.length > 0) {
        this.lastError =
          '当前嘉立创 EDA 渲染会话已失效（SESSION_DEAD，原工程标签页已关闭或重载），请在嘉立创 EDA 中重新打开/激活目标工程图页后重试';
      } else {
        this.lastError = '未检测到已打开的嘉立创EDA专业版窗口会话';
      }
      return preferred;
    } catch (err) {
      this.cachedSession = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private serializeInvoke<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.invokeChain.then(fn, fn);
    this.invokeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Execute an arbitrary async JS body inside the active EasyEDA Pro editor session.
   * Parameters are passed safely as `__CLI__.args`.
   */
  async evalScript<T = unknown>(
    code: string,
    args?: Record<string, unknown>,
    timeoutMs = 15000,
  ): Promise<T> {
    return await this.serializeInvoke(async () => {
      let lastSessionId = '';
      const runOnce = async (forceRefresh: boolean): Promise<T> => {
        const session = await this.probeSession(forceRefresh);
        if (!session?.sessionId) {
          throw new Error(this.lastError ?? 'EasyEDA Pro CLI 未发现活跃编辑器窗口');
        }
        lastSessionId = session.sessionId;
        const input: Record<string, unknown> = {
          session: session.sessionId,
          code,
          timeout: Math.max(1000, Math.min(86_400_000, Math.round(timeoutMs))),
        };
        if (args !== undefined) {
          input.args = args;
        }
        const res = (await this.callCliCommand('invoke', input, timeoutMs)) as T;
        this.deadSessions.delete(session.sessionId);
        return res;
      };

      const retryDelaysMs = [250, 500];
      let attempt = 0;
      while (true) {
        try {
          return await runOnce(attempt > 0);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isSessionDead = /SESSION_DEAD|render is gone/i.test(msg);
          if (isSessionDead && lastSessionId) {
            this.markSessionDead(lastSessionId);
          }
          // If cached session closed or restarted, refresh session list and retry (up to 2x with brief pause on SESSION_DEAD)!
          const isRetryable = /session|not\s*found|closed|disconnected|bridge|EPIPE|进程断开/i.test(msg);
          if (isRetryable && attempt < retryDelaysMs.length) {
            const delay = isSessionDead ? retryDelaysMs[attempt] : 0;
            attempt += 1;
            this.cachedSession = null;
            if (delay > 0) {
              await new Promise((r) => setTimeout(r, delay));
            }
            continue;
          }
          throw err;
        }
      }
    });
  }

  private flushMicroBatch(): void {
    this.microBatchScheduled = false;
    const batch = this.microBatch;
    this.microBatch = [];
    if (batch.length === 0) return;

    if (batch.length === 1) {
      const item = batch[0];
      this.evalScript(
        CALL_EDA_WRAPPER_CODE,
        { methodPath: item.methodPath, args: encodeRpcArgs(item.args) },
        item.timeoutMs,
      ).then(item.resolve, item.reject);
      return;
    }

    const hasWrite = batch.some((item) => WRITE_METHOD_HINT_RE.test(item.methodPath));
    const effectiveTimeout = computeBatchInvokeTimeoutMs(
      batch.map((item) => item.timeoutMs),
      hasWrite,
    );
    const calls = batch.map((item) => ({
      methodPath: item.methodPath,
      args: encodeRpcArgs(item.args),
    }));

    this.evalScript<Array<{ ok: boolean; value?: unknown; error?: string }>>(
      CALL_EDA_BATCH_WRAPPER_CODE,
      { calls, sequential: hasWrite },
      effectiveTimeout,
    ).then(
      (results) => {
        if (!Array.isArray(results) || results.length !== batch.length) {
          const err = new Error('EasyEDA CLI batch invoke 返回长度异常');
          for (const item of batch) item.reject(err);
          return;
        }
        for (let i = 0; i < batch.length; i++) {
          const r = results[i];
          if (r && r.ok) {
            batch[i].resolve(r.value);
          } else {
            batch[i].reject(new Error(r?.error ?? `Unknown EDA CLI error: ${batch[i].methodPath}`));
          }
        }
      },
      (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        for (const item of batch) item.reject(error);
      },
    );
  }

  /**
   * Drop-in replacement for WebSocket `bridge.callEda(methodPath, args, timeoutMs)`.
   * Automatically coalesces same-tick `Promise.all` calls into one single CLI invoke (0ms extra delay, 25x faster!).
   */
  callEda(methodPath: string, args: unknown[] = [], timeoutMs = 15000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.microBatch.push({ methodPath, args, timeoutMs, resolve, reject });
      if (!this.microBatchScheduled) {
        this.microBatchScheduled = true;
        queueMicrotask(() => this.flushMicroBatch());
      }
    });
  }
}
