import fs from 'node:fs';
import { execSync, spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pinionDir = path.join(rootDir, 'packages', 'pinion-ui');
const devDaemonEntry = path.join(rootDir, 'packages', 'agent-daemon', 'dist', 'index.js');
const releaseDaemonEntry = path.join(rootDir, 'release', 'agent', 'dist', 'index.js');
const daemonEntry = fs.existsSync(devDaemonEntry) ? devDaemonEntry : releaseDaemonEntry;
const piHome = path.join(rootDir, 'release', 'agent', 'pi-home');
const assetsDir = path.join(rootDir, 'packages', 'agent-assets');
for (const managed of ['extensions', 'prompts', 'lessons', 'subcircuits']) {
  const src = path.join(assetsDir, managed);
  if (fs.existsSync(src)) {
    fs.mkdirSync(piHome, { recursive: true });
    fs.cpSync(src, path.join(piHome, managed), { recursive: true, force: true });
  }
}
const PINION_URL = 'http://127.0.0.1:49630/';

function checkHttp(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1000 }, (res) => {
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

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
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

// If Pinion is already running, just open browser and exit cleanly
if (await checkHttp('http://127.0.0.1:49630/api/health')) {
  openBrowser(PINION_URL);
  process.exit(0);
}

const bundledBun = path.join(rootDir, 'release', 'bun', process.platform === 'win32' ? 'bun.exe' : 'bun');
const bunExe = fs.existsSync(bundledBun)
  ? bundledBun
  : typeof globalThis.Bun !== 'undefined'
    ? process.execPath
    : 'bun';
const sharedEnv = {
  ...process.env,
  EDA_UI_URL: PINION_URL,
  EDA_PI_HOME: piHome,
  PI_CODING_AGENT_DIR: piHome,
  EDA_BUN_BINARY: bunExe,
  PI_RUNTIME_BINARY: bunExe,
  PI_NODE_BINARY: bunExe,
};

const children = [];
let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    killTree(child.pid);
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('exit', () => {
  for (const child of children) {
    killTree(child.pid);
  }
});

// 1. Start EasyEDA bridge daemon on Bun attached to this same terminal (no extra window)
if (!(await checkHttp('http://127.0.0.1:49620/health'))) {
  console.log('[eda-pi] Starting EasyEDA bridge daemon on Bun (127.0.0.1:49620)...');
  const daemon =
    process.platform === 'win32' && bunExe === 'bun'
      ? spawn('cmd.exe', ['/c', 'bun', daemonEntry], {
          cwd: rootDir,
          env: sharedEnv,
          stdio: 'inherit',
        })
      : spawn(bunExe, [daemonEntry], {
          cwd: rootDir,
          env: sharedEnv,
          stdio: 'inherit',
        });
  children.push(daemon);
}

// 2. Start Pinion Web UI attached to this same terminal (no extra window)
console.log('[eda-pi] Starting Pinion Web UI (http://127.0.0.1:49630)...');
const pinion =
  process.platform === 'win32' && bunExe === 'bun'
    ? spawn('cmd.exe', ['/c', 'bun', 'run', 'dev'], {
        cwd: pinionDir,
        env: sharedEnv,
        stdio: 'inherit',
      })
    : spawn(bunExe, ['run', 'dev'], {
        cwd: pinionDir,
        env: sharedEnv,
        stdio: 'inherit',
      });
children.push(pinion);

pinion.on('exit', () => shutdown());

// 3. Poll until Pinion is ready, then open default browser once
(async () => {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (shuttingDown) return;
    if (await checkHttp('http://127.0.0.1:49630/api/health')) {
      openBrowser(PINION_URL);
      return;
    }
  }
})();
