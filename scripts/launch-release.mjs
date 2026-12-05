/**
 * Standalone release launcher: EasyEDA bridge daemon + Pinion console.
 *
 * `scripts/bundle-release.mjs` copies this file to `release/scripts/launch.mjs`.
 * Everything it needs sits next to it: `agent/` (daemon + bundled pi),
 * `pinion/` (Next standalone server) and `bun/` (portable Bun runtime).
 *
 * Env: PINION_HOST, PINION_PORT (default 127.0.0.1:49630), and
 * EDA_NO_BROWSER=1 to start the services without opening a browser window.
 */
import { execSync, spawn } from 'node:child_process';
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

const port = Number(process.env.PINION_PORT?.trim() || 49630);
const host = process.env.PINION_HOST?.trim() || '127.0.0.1';
const url = `http://127.0.0.1:${port}/`;
const daemonPort = 49620;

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
    console.error('[eda-pi] The release bundle looks incomplete — rebuild it with `pnpm run release`.');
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
  EDA_PI_HOME: piHome,
  PI_CODING_AGENT_DIR: piHome,
  EDA_UI_URL: url,
  PINION_PORT: String(port),
  PORT: String(port),
  HOSTNAME: host,
  DATABASE_URL: `file:${dbFile}`,
  PI_BINARY: piCli,
  PI_NODE_BINARY: process.execPath,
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

// 1. EasyEDA bridge daemon (skipped when one is already listening).
if (!(await checkHttp(`http://127.0.0.1:${daemonPort}/health`))) {
  console.log(`[eda-pi] Starting EasyEDA bridge daemon (127.0.0.1:${daemonPort})...`);
  children.push(spawn(process.execPath, [daemonEntry], { cwd: rootDir, env, stdio: 'inherit' }));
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
