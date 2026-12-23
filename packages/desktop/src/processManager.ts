import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, createWriteStream, type WriteStream } from 'node:fs';
import { copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export const DAEMON_URL = 'http://127.0.0.1:49620';
export const PINION_URL = 'http://127.0.0.1:49630';

type ServiceName = 'daemon' | 'pinion';
type Phase = 'checking' | 'starting' | 'online' | 'error';

interface ServiceStatus {
  state: Phase;
  ownership: 'desktop' | 'external' | null;
  error: string | null;
}

export interface DesktopServiceStatus {
  daemon: ServiceStatus;
  pinion: ServiceStatus;
  logs: string[];
}

interface Service {
  status: ServiceStatus;
  child?: ChildProcess;
  deadline?: number;
  stopping?: Promise<void>;
}

interface ManagerOptions {
  repoDir: string;
  runtimeDir?: string;
  dataDir: string;
  logsDir: string;
  preferDev: boolean;
  onStatusChange: (status: DesktopServiceStatus) => void;
}

interface LaunchCommand {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

const names: ServiceName[] = ['daemon', 'pinion'];
const endpoints = { daemon: DAEMON_URL + '/health', pinion: PINION_URL + '/' };
const startupTimeoutMs = 90_000;
const runFile = promisify(execFile);

async function probe(name: ServiceName): Promise<'online' | 'occupied' | 'unreachable'> {
  try {
    const response = await fetch(endpoints[name], {
      method: name === 'daemon' ? 'GET' : 'HEAD',
      signal: AbortSignal.timeout(1500),
      redirect: 'manual',
    });
    if (name === 'daemon' && response.ok) {
      const body = await response.json().catch(() => null);
      return body?.ok === true && body.service === 'eda-pi-agent' ? 'online' : 'occupied';
    }
    await response.body?.cancel();
    if (name !== 'pinion' || response.status < 200 || response.status >= 400) return 'occupied';
    const health = await fetch(PINION_URL + '/api/health', {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    });
    const body = await health.json().catch(() => null);
    return health.ok && body?.ok === true && body.data?.app === 'Pinion' ? 'online' : 'occupied';
  } catch {
    return 'unreachable';
  }
}

function isRunning(child: ChildProcess): boolean {
  return Boolean(child.pid && child.exitCode === null && child.signalCode === null);
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function stopTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (!isRunning(child)) return;
    try {
      await runFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, timeout: 5000,
      });
    } catch (error) {
      if (isRunning(child)) {
        child.kill('SIGKILL');
        throw error;
      }
    }
  } else if (signalGroup(child.pid, 'SIGTERM')) {
    const deadline = Date.now() + 1500;
    while (signalGroup(child.pid, 0) && Date.now() < deadline) await delay(50);
    signalGroup(child.pid, 'SIGKILL');
  }
  const deadline = Date.now() + 1500;
  while (isRunning(child) && Date.now() < deadline) await delay(50);
  if (isRunning(child)) throw new Error('进程未能退出 (PID ' + child.pid + ')');
}

export class ProcessManager {
  private readonly services: Record<ServiceName, Service> = {
    daemon: { status: { state: 'checking', ownership: null, error: null } },
    pinion: { status: { state: 'checking', ownership: null, error: null } },
  };
  private readonly controlSecret = process.env.EDA_CONTROL_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
  private readonly logs: string[] = [];
  private logFile?: WriteStream;
  private polling?: ReturnType<typeof setTimeout>;
  private checkInFlight?: Promise<void>;
  private restartInFlight?: Promise<DesktopServiceStatus>;
  private runtimePrepared?: Promise<void>;
  private paused = false;
  private closing = false;

  constructor(private readonly options: ManagerOptions) {}

  getStatus(): DesktopServiceStatus {
    return {
      daemon: { ...this.services.daemon.status },
      pinion: { ...this.services.pinion.status },
      logs: this.logs.slice(),
    };
  }

  async start(): Promise<void> {
    await mkdir(this.options.logsDir, { recursive: true });
    if (this.closing) return;
    this.logFile = createWriteStream(path.join(this.options.logsDir, 'desktop-services.log'));
    this.logFile.on('error', error => {
      this.logFile = undefined;
      this.log('desktop', '无法写入日志文件：' + error.message);
    });
    await this.restart();
  }

  restart(): Promise<DesktopServiceStatus> {
    if (this.closing) return Promise.resolve(this.getStatus());
    if (!this.restartInFlight) {
      this.restartInFlight = this.restartOwned().finally(() => { this.restartInFlight = undefined; });
    }
    return this.restartInFlight;
  }

  async stop(): Promise<void> {
    this.closing = true;
    this.pausePolling();
    await Promise.allSettled([this.checkInFlight, this.restartInFlight]);
    await Promise.allSettled(names.map(name => this.stopService(name)));
    const file = this.logFile;
    if (file && !file.closed) {
      await new Promise<void>(resolve => {
        file.once('close', resolve);
        file.end();
      });
    }
  }

  private async restartOwned(): Promise<DesktopServiceStatus> {
    this.pausePolling();
    try {
      await this.checkInFlight;
      await Promise.all(names.map(name => this.stopService(name)));
      if (!this.closing) await this.checkServices(true);
      return this.getStatus();
    } finally {
      this.paused = false;
      this.scheduleCheck();
    }
  }

  private pausePolling(): void {
    this.paused = true;
    clearTimeout(this.polling);
  }

  private scheduleCheck(): void {
    if (this.paused || this.closing) return;
    const starting = names.some(name => this.services[name].status.state === 'starting');
    this.polling = setTimeout(() => {
      this.checkInFlight = this.checkServices(false).finally(() => {
        this.checkInFlight = undefined;
        this.scheduleCheck();
      });
    }, starting ? 800 : 8000);
  }

  private async checkServices(launchMissing: boolean): Promise<void> {
    await Promise.all(names.map(async name => {
      const service = this.services[name];
      try {
        const result = await probe(name);
        if (this.closing) return;
        if (result === 'online') {
          service.deadline = undefined;
          if (service.status.state !== 'online') this.log(name, '服务已就绪');
          service.status = {
            state: 'online',
            ownership: service.child ? 'desktop' : 'external',
            error: null,
          };
          return;
        }
        if (service.child) {
          if (service.deadline && Date.now() >= service.deadline) {
            await this.stopService(name);
            this.setError(name, '等待服务就绪超时，请查看日志后重试');
          } else if (!service.deadline && service.status.state === 'online') {
            this.setError(name, '服务健康检查失败');
          }
          return;
        }
        if (result === 'occupied') {
          this.setError(name, '端口已有 HTTP 响应，但服务健康检查未通过');
        } else if (launchMissing) {
          await this.launch(name);
        } else if (service.status.state !== 'error') {
          this.setError(name, '服务已断开');
        }
      } catch (error) {
        this.setError(name, error instanceof Error ? error.message : String(error));
      }
    }));
    this.options.onStatusChange(this.getStatus());
  }

  private async command(name: ServiceName): Promise<LaunchCommand> {
    const { repoDir, runtimeDir, dataDir, preferDev } = this.options;
    const piHome = runtimeDir
      ? path.join(dataDir, 'pi-home')
      : path.join(repoDir, 'release', 'agent', 'pi-home');
    const workspaces = path.resolve(piHome, '..', 'workspaces');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      EDA_CONTROL_SECRET: this.controlSecret,
      EDA_PI_HOME: piHome,
      EDA_MEMORY_DIR: process.env.EDA_MEMORY_DIR?.trim() || path.join(piHome, 'memory'),
      PI_CODING_AGENT_DIR: piHome,
      EDA_TRANSPORT: 'cli',
      EDA_PORT: '49620',
      EDA_UI_URL: PINION_URL,
      PINION_UI_URL: PINION_URL,
      EDA_DAEMON_URL: DAEMON_URL,
      PINION_HOST: '127.0.0.1',
      HOSTNAME: '127.0.0.1',
      PINION_PORT: '49630',
      PORT: '49630',
      PI_DEFAULT_CWD: workspaces,
    };
    const agentDir = runtimeDir
      ? path.join(runtimeDir, 'agent')
      : path.join(repoDir, 'packages', 'agent-daemon');
    if (runtimeDir) {
      // Point read-only bundled assets directly at packaged runtime/pi-assets so first boot
      // never duplicates ~120 MB of ONNX weights / distilled RAG pack / vector seed into userData.
      const assetsDir = path.join(runtimeDir, 'pi-assets');
      const modelsDir = path.join(assetsDir, 'models');
      const gnnDir = path.join(modelsDir, 'pcb-gnn');
      const ragPack = path.join(assetsDir, 'subcircuits', 'distilled-rag-pack.json');
      const seedVec = path.join(assetsDir, 'memory', 'parts-vectors-seed.db');
      const ragModelsDir = path.join(runtimeDir, 'rag-models');
      const rustBin = path.join(agentDir, 'bin', process.platform === 'win32' ? 'eda-core-cli.exe' : 'eda-core-cli');
      if (existsSync(modelsDir)) env.EDA_NEURAL_MODEL_DIR ??= modelsDir;
      if (existsSync(gnnDir)) env.EDA_GNN_MODEL_DIR ??= gnnDir;
      if (existsSync(ragPack)) env.EDA_DISTILLED_RAG_PACK_PATH ??= ragPack;
      if (existsSync(seedVec)) env.EDA_SEED_VECTOR_PATH ??= seedVec;
      if (existsSync(ragModelsDir)) env.EDA_RAG_MODELS_DIR ??= ragModelsDir;
      if (existsSync(rustBin)) env.EDA_CORE_BIN ??= rustBin;
    }
    const bundledBun = path.join(runtimeDir ?? path.join(repoDir, 'release'), 'bun',
      process.platform === 'win32' ? 'bun.exe' : 'bun');
    const bunExecutable = runtimeDir ? bundledBun : existsSync(bundledBun) ? bundledBun : 'bun';
    env.EDA_BUN_BINARY ??= bunExecutable;
    const piEntry = path.join(agentDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    if (existsSync(piEntry)) {
      env.PI_BINARY ??= piEntry;
      env.PI_RUNTIME_BINARY ??= bunExecutable;
      env.PI_NODE_BINARY ??= bunExecutable;
    }

    if (runtimeDir) {
      this.runtimePrepared ??= this.prepareRuntime(runtimeDir, piHome, workspaces).catch(error => {
        this.runtimePrepared = undefined;
        throw error;
      });
      await this.runtimePrepared;
      env.DATABASE_URL ??= 'file:' + path.join(dataDir, 'pinion.db');
    } else {
      this.runtimePrepared ??= this.syncMonorepoAssets(repoDir, piHome).catch(error => {
        this.runtimePrepared = undefined;
        this.log('desktop', '同步开发期 agent-assets 失败：' + (error instanceof Error ? error.message : String(error)));
      });
      await this.runtimePrepared;
    }

    if (name === 'daemon') {
      const entry = path.join(agentDir, 'dist', 'index.js');
      if (!existsSync(entry)) throw new Error('找不到 daemon 构建产物 ' + entry);
      if (runtimeDir && !existsSync(bundledBun)) {
        throw new Error('打包资源缺少当前平台的 Bun 运行时');
      }
      const cwd = runtimeDir ? workspaces : repoDir;
      if (process.platform === 'win32' && bunExecutable === 'bun') {
        return { executable: 'cmd.exe', args: ['/d', '/c', 'bun', entry], cwd, env };
      }
      return { executable: bunExecutable, args: [entry], cwd, env };
    }

    const executable = bunExecutable;
    if (runtimeDir) {
      const cwd = path.join(runtimeDir, 'pinion');
      if (!existsSync(path.join(cwd, 'server.js')) || !existsSync(bundledBun)) {
        throw new Error('打包资源缺少 Pinion standalone 服务或当前平台的 Bun');
      }
      env.NODE_ENV = 'production';
      return { executable, args: ['--bun', 'server.js'], cwd, env };
    }
    const cwd = path.join(repoDir, 'packages', 'pinion-ui');
    const production = !preferDev && existsSync(path.join(cwd, '.next', 'BUILD_ID'));
    env.NODE_ENV = production ? 'production' : 'development';
    const args = ['run', production ? 'start' : 'dev'];
    if (process.platform === 'win32' && executable === 'bun') {
      return { executable: 'cmd.exe', args: ['/d', '/c', 'bun', ...args], cwd, env };
    }
    return { executable, args, cwd, env };
  }

  private async prepareRuntime(runtimeDir: string, piHome: string, workspaces: string): Promise<void> {
    await mkdir(workspaces, { recursive: true });
    await mkdir(path.join(piHome, 'memory'), { recursive: true });
    const assets = path.join(runtimeDir, 'pi-assets');
    if (!existsSync(assets)) return;
    // Keep user-owned files (auth.json, models.json, mcp.json, tools-config.json, memory/) intact,
    // while always refreshing lightweight managed code/prompt/lesson/subcircuit assets on upgrade.
    // Heavy read-only assets (models/, memory/parts-vectors-seed.db, distilled-rag-pack.json) are
    // consumed directly in-place from runtime/pi-assets via env vars without duplicating disk space.
    for (const managed of ['extensions', 'prompts', 'lessons']) {
      const src = path.join(assets, managed);
      if (existsSync(src)) {
        await cp(src, path.join(piHome, managed), { recursive: true, force: true });
      }
    }
    const subcircuitsSrc = path.join(assets, 'subcircuits');
    if (existsSync(subcircuitsSrc)) {
      await cp(subcircuitsSrc, path.join(piHome, 'subcircuits'), {
        recursive: true,
        force: true,
        filter: (src) => path.basename(src) !== 'distilled-rag-pack.json',
      });
    }
    const defaultMcp = path.join(assets, 'mcp.json');
    const targetMcp = path.join(piHome, 'mcp.json');
    if (existsSync(defaultMcp) && !existsSync(targetMcp)) {
      await copyFile(defaultMcp, targetMcp);
    }
  }

  private async syncMonorepoAssets(repoDir: string, piHome: string): Promise<void> {
    const assets = path.join(repoDir, 'packages', 'agent-assets');
    if (!existsSync(assets)) return;
    await mkdir(piHome, { recursive: true });
    for (const managed of ['extensions', 'prompts', 'lessons', 'subcircuits']) {
      const src = path.join(assets, managed);
      if (existsSync(src)) {
        await cp(src, path.join(piHome, managed), { recursive: true, force: true });
      }
    }
  }

  private async launch(name: ServiceName): Promise<void> {
    const service = this.services[name];
    service.status = { state: 'starting', ownership: 'desktop', error: null };
    const command = await this.command(name);
    if (this.closing) return;
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      env: command.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    service.child = child;
    service.deadline = Date.now() + startupTimeoutMs;
    this.log(name, '已启动 ' + command.executable + (child.pid ? ' (PID ' + child.pid + ')' : ''));
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream }).on('line', line => this.log(name, line));
    }
    child.once('error', error => {
      if (service.child === child && !service.stopping) {
        if (!child.pid) service.child = undefined;
        this.setError(name, error.message);
      }
    });
    child.once('exit', (code, signal) => {
      if (service.child !== child || service.stopping) return;
      this.setError(name, '进程已退出 (' + (signal ?? code) + ')');
      // A POSIX process group can outlive its leader.
      void this.stopService(name).catch(() => {});
    });
  }

  private stopService(name: ServiceName): Promise<void> {
    const service = this.services[name];
    const child = service.child;
    if (service.stopping) return service.stopping;
    if (!child) return Promise.resolve();
    service.stopping = stopTree(child).then(() => {
      service.child = undefined;
      service.deadline = undefined;
      child.stdout?.destroy();
      child.stderr?.destroy();
    }).catch(error => {
      this.setError(name, '清理子进程失败：' + String(error));
      throw error;
    }).finally(() => { service.stopping = undefined; });
    return service.stopping;
  }

  private setError(name: ServiceName, error: string): void {
    const service = this.services[name];
    if (service.status.error !== error) this.log(name, error);
    service.status = { state: 'error', ownership: service.child ? 'desktop' : null, error };
  }

  private log(name: ServiceName | 'desktop', message: string): void {
    const line = '[' + new Date().toISOString() + '] [' + name + '] ' + message.slice(0, 4096);
    this.logs.push(line);
    if (this.logs.length > 200) this.logs.shift();
    this.logFile?.write(line + '\n');
  }
}
