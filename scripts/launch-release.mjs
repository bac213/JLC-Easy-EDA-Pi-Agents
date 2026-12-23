/**
 * Standalone release launcher: EasyEDA bridge daemon + Pinion console.
 *
 * `scripts/bundle-release.mjs` copies this file to `release/scripts/launch.mjs`.
 * Everything it needs sits next to it: `agent/` (daemon + bundled pi),
 * `pinion/` (Next standalone server) and `bun/` (portable Bun runtime).
 *
 * Env: PINION_HOST, PINION_PORT (default 127.0.0.1:49630),
 * EDA_NO_BROWSER=1 to start the services without opening a browser window, and
 * EDA_STRICT_AGENT_IDENTITY=1 to opt into strict deny-by-default RBAC for non-human callers.
 */
import { execSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const agentDir = path.join(rootDir, 'agent');
const pinionDir = path.join(rootDir, 'pinion');
const bunPath = path.join(rootDir, 'bun', process.platform === 'win32' ? 'bun.exe' : 'bun');
const daemonEntry = path.join(agentDir, 'dist', 'index.js');
const pinionEntry = path.join(pinionDir, 'server.js');
const piHome = path.join(agentDir, 'pi-home');
const workspaces = path.join(agentDir, 'workspaces');
const piCli = path.join(
  agentDir,
  'node_modules',
  '@earendil-works',
  'pi-coding-agent',
  'dist',
  'bundle',
  'cli.js',
);
const dbFile = path.join(pinionDir, 'data', 'pinion.db');
// Persistent parts memory lives OUTSIDE release/ (default: <repo>/data/memory) so rebuilding the
// bundle can never wipe it. Override with EDA_MEMORY_DIR; falls back to pi-home/memory.
const externalMemoryDir = path.resolve(rootDir, '..', 'data', 'memory');
const memoryDir =
  process.env.EDA_MEMORY_DIR?.trim() ||
  (fs.existsSync(path.join(externalMemoryDir, 'parts-memory.db')) ? externalMemoryDir : path.join(piHome, 'memory'));
console.log(`[eda-pi] parts memory dir: ${memoryDir}`);

const port = Number(process.env.PINION_PORT?.trim() || 49630);
const host = process.env.PINION_HOST?.trim() || '127.0.0.1';
const url = `http://127.0.0.1:${port}/`;
const daemonPort = Number(process.env.EDA_PORT?.trim() || 49620);

function checkHttp(target) {
  return new Promise((resolve) => {
    const req = http.get(target, { timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function openBrowser(target) {
  if (process.env.EDA_NO_BROWSER?.trim()) return;
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // already exited
  }
}

for (const [label, file] of [
  ['daemon', daemonEntry],
  ['Pinion console', pinionEntry],
  ['bundled Bun', bunPath],
]) {
  if (!fs.existsSync(file)) {
    console.error(`[eda-pi] missing ${label}: ${file}`);
    console.error('[eda-pi] The release bundle looks incomplete — rebuild it with `bun run release`.');
    process.exit(1);
  }
}

// Already running: just open the console and leave the processes alone.
if (await checkHttp(`http://127.0.0.1:${port}/api/health`)) {
  openBrowser(url);
  process.exit(0);
}

const env = {
  ...process.env,
  NODE_ENV: 'production',
  // Identity mode posture:
  // - `EDA_CONTROL_SECRET` enables signed per-session agent identity tokens and authenticates
  //   the Pinion human control plane (`x-eda-caller: human_ui`) by default.
  // - Set `EDA_STRICT_AGENT_IDENTITY=1` to opt into strict deny-by-default RBAC for non-human
  //   callers (only `/health`, `/api/eda/environment`, `/api/eda/pcb/rust-core/status`, and
  //   `/api/eda/neural/status` remain open as public read-only health probes).
  EDA_CONTROL_SECRET: process.env.EDA_CONTROL_SECRET?.trim() || crypto.randomBytes(32).toString('hex'),
  EDA_PI_HOME: piHome,
  EDA_MEMORY_DIR: memoryDir,
  PI_CODING_AGENT_DIR: piHome,
  EDA_NEURAL_MODEL_DIR: process.env.EDA_NEURAL_MODEL_DIR?.trim() || path.join(piHome, 'models'),
  ...(fs.existsSync(path.join(rootDir, 'rag-models'))
    ? { EDA_RAG_MODELS_DIR: process.env.EDA_RAG_MODELS_DIR?.trim() || path.join(rootDir, 'rag-models') }
    : {}),
  EDA_DISTILLED_RAG_PACK_PATH:
    process.env.EDA_DISTILLED_RAG_PACK_PATH?.trim() || path.join(piHome, 'subcircuits', 'distilled-rag-pack.json'),
  EDA_UI_URL: url,
  EDA_PORT: String(daemonPort),
  PINION_PORT: String(port),
  PORT: String(port),
  HOSTNAME: host,
  DATABASE_URL: `file:${dbFile}`,
  EDA_BUN_BINARY: bunPath,
  PI_BINARY: piCli,
  PI_RUNTIME_BINARY: bunPath,
  PI_NODE_BINARY: bunPath,
  PI_DEFAULT_CWD: workspaces,
};

const children = [];
let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) killTree(child.pid);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('exit', () => {
  for (const child of children) killTree(child.pid);
});

// 1. EasyEDA bridge daemon on the bundled Bun runtime (skipped when already listening).
if (!(await checkHttp(`http://127.0.0.1:${daemonPort}/health`))) {
  console.log(`[eda-pi] Starting EasyEDA bridge daemon on Bun (127.0.0.1:${daemonPort})...`);
  children.push(spawn(bunPath, [daemonEntry], { cwd: rootDir, env, stdio: 'inherit' }));
}

// 2. Pinion console on the bundled Bun runtime.
console.log(`[eda-pi] Starting Pinion console (${url})...`);
const pinion = spawn(bunPath, [pinionEntry], { cwd: pinionDir, env, stdio: 'inherit' });
children.push(pinion);
pinion.on('exit', () => shutdown());

// 3. Open the browser once the console answers.
(async () => {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (shuttingDown) return;
    if (await checkHttp(`http://127.0.0.1:${port}/api/health`)) {
      openBrowser(url);
      return;
    }
  }
})();
