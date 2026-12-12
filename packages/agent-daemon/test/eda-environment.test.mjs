import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EdaBridge } from '../dist/bridge/edaBridge.js';
import { createEdaEnvironment } from '../dist/bridge/edaEnvironment.js';

async function temporaryDirectory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-environment-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakeBridge({ active = false, answers = {}, connectOnProbe = false } = {}) {
  const calls = [];
  return {
    calls,
    getTransportInfo: () => ({
      activeTransport: active ? 'cli' : 'none',
      cli: { available: true, connected: active },
    }),
    async probeCliNow(force) {
      assert.equal(force, true);
      if (connectOnProbe) active = true;
      return active;
    },
    async callEda(method, args) {
      assert.deepEqual(args, []);
      calls.push(method);
      if (!Object.hasOwn(answers, method)) throw new Error('API unavailable');
      return answers[method];
    },
  };
}

test('defaults to CLI and honors explicit transport overrides', (t) => {
  const original = process.env.EDA_TRANSPORT;
  t.after(() => {
    if (original === undefined) delete process.env.EDA_TRANSPORT;
    else process.env.EDA_TRANSPORT = original;
  });
  delete process.env.EDA_TRANSPORT;
  assert.equal(new EdaBridge(() => {}, () => {}).getTransportInfo().mode, 'cli');
  for (const [value, expected] of [['auto', 'auto'], [' ws ', 'ws'], ['CLI', 'cli'], ['bad', 'cli']]) {
    process.env.EDA_TRANSPORT = value;
    assert.equal(new EdaBridge(() => {}, () => {}).getTransportInfo().mode, expected);
  }
});

test('resolves Linux config and the paths in config.json, and refreshes a cached scan', async (t) => {
  const home = await temporaryDirectory(t);
  const dataDir = path.join(home, '.config', 'lceda-pro');
  await fs.mkdir(path.join(home, 'Documents', 'LCEDA-Pro'), { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'config.json');
  const config = {
    type: 'HALF_OFFLINE',
    APP_PROJECT_DIR: ['projects', 'example-projects', 'projects'],
    ONLINE_BACKUP_DIR: 'online-projects-backup',
    LIB_DIR: ['libraries', '~/custom-libs'],
    TMP_BACKUP_DIR: path.join(home, 'recovery'),
  };
  await fs.writeFile(configFile, '\uFEFF' + JSON.stringify(config));
  const bridge = fakeBridge();
  const env = createEdaEnvironment(bridge, { platform: 'linux', homeDir: home, dataDir: '' });
  const initial = await env();

  assert.equal(initial.platform, 'linux');
  assert.equal(initial.dataDir, dataDir);
  assert.equal(initial.runMode, 'half_offline');
  assert.equal(initial.runModeSource, 'config');
  assert.deepEqual(initial.configPaths, {
    configFile,
    APP_PROJECT_DIR: [path.join(dataDir, 'projects'), path.join(dataDir, 'example-projects')],
    ONLINE_BACKUP_DIR: path.join(dataDir, 'online-projects-backup'),
    LIB_DIR: [path.join(dataDir, 'libraries'), path.join(home, 'custom-libs')],
    TMP_BACKUP_DIR: path.join(home, 'recovery'),
  });

  await fs.writeFile(configFile, JSON.stringify({ ...config, type: 'OFFLINE' }));
  assert.equal((await env()).runMode, 'half_offline');
  assert.equal((await env(true)).runMode, 'offline');
  assert.deepEqual(bridge.calls, []);
});

test('scans eprj3 folder projects and takes the newest ZIP in each backup folder', async (t) => {
  const dataDir = await temporaryDirectory(t);
  const file = async (name, date = '2026-01-01T00:00:00Z') => {
    const target = path.join(dataDir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, '');
    await fs.utimes(target, new Date(date), new Date(date));
    return target;
  };

  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ APP_PROJECT_DIR: 'projects' }));
  const indexPath = await file('projects/board.eprj3/board.eprj3');
  await file('projects/board.eprj3/.git');
  await file('projects/board.eprj3/.eda-agent/plan.yaml');
  await file('projects/board.eprj3/PCB/top.epcb', '2026-02-01T00:00:00Z');
  await file('projects/board.eprj3/SCH/page.esch');
  await file('projects/category/other/other.EPRJ3');
  await file('projects/missing-index.eprj3/board.epcb');
  await file('projects/a-standalone.eprj3');

  const newest = await file('online-projects-backup/cloud-id/a.ZIP', '2026-03-01T00:00:00Z');
  await file('online-projects-backup/cloud-id/z.zip', '2026-02-01T00:00:00Z');
  await file('online-projects-backup/cloud-id/ignore.txt', '2026-04-01T00:00:00Z');
  await file('online-projects-backup/other-id/single.zip');
  await file('online-projects-backup/empty-id/ignore.txt');
  await file('online-projects-backup/ungrouped.zip');

  const env = await createEdaEnvironment(fakeBridge(), { dataDir })();
  assert.deepEqual(env.localEprj3Projects.map(project => project.name), ['board', 'other']);
  assert.deepEqual(env.localEprj3Projects[0], {
    name: 'board',
    dirPath: path.dirname(indexPath),
    indexPath,
    hasGit: true,
    hasAgentDir: true,
    hasPcb: true,
    hasSch: true,
    updatedAt: '2026-02-01T00:00:00.000Z',
  });
  assert.deepEqual(env.onlineBackups.map(backup => backup.name), ['cloud-id', 'other-id']);
  assert.deepEqual(env.onlineBackups[0], {
    name: 'cloud-id',
    dirPath: path.dirname(newest),
    zipPath: newest,
    updatedAt: '2026-03-01T00:00:00.000Z',
  });
});

test('refresh detects a CLI session and sys_Environment takes precedence over config', async (t) => {
  const dataDir = await temporaryDirectory(t);
  await fs.writeFile(path.join(dataDir, 'config.json'), '{"type":"OFFLINE"}');
  const answers = {
    'sys_Environment.isOnlineMode': true,
    'sys_Environment.isHalfOfflineMode': false,
    'sys_Environment.isOfflineMode': false,
    'sys_Environment.getEditorCurrentVersion': '4.1.128',
  };
  const bridge = fakeBridge({ answers, connectOnProbe: true });
  const getEnvironment = createEdaEnvironment(bridge, { dataDir });
  assert.equal((await getEnvironment()).runMode, 'offline');
  const live = await getEnvironment(true);
  assert.equal(live.runMode, 'online');
  assert.equal(live.runModeSource, 'sys_Environment');
  assert.equal(live.editorVersion, '4.1.128');
  assert.equal(live.cli.connected, true);
  assert.deepEqual(bridge.calls, Object.keys(answers));

  answers['sys_Environment.isOnlineMode'] = false;
  answers['sys_Environment.isHalfOfflineMode'] = true;
  assert.equal((await getEnvironment()).runMode, 'half_offline');

  delete answers['sys_Environment.isHalfOfflineMode'];
  assert.equal((await getEnvironment()).runMode, 'unknown');
});
