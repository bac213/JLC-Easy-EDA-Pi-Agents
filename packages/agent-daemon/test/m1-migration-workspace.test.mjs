import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  archiveSessionDigest, createCheckpoint, ensureProjectGitignore, getProjectGitStatus,
  initProjectGit, isEprj3ProjectDir, resolveWorktreesRoot,
} from '../dist/tools/eprj3WorkspaceService.js';
import { createMigrationService } from '../dist/tools/migrationService.js';

const exec = promisify(execFile);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-m1-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function write(root, relativePath, data = '') {
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
  return file;
}

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
}

test('Git initializes, ignores transient files and commits a stripped session snapshot', async t => {
  const project = path.join(await tempDir(t), 'power-board.eprj3');
  const index = await write(project, 'power-board.EPRJ3', 'project index');
  assert.equal(await isEprj3ProjectDir(project), true);
  assert.equal(await isEprj3ProjectDir(path.dirname(project)), false);
  assert.equal(await isEprj3ProjectDir(index), false);
  const gitignore = await write(project, '.gitignore', 'local-only.txt\r\n.eda-agent/\r\n');
  const retained = [
    '.eda-agent/.eda-project.json', '.eda-agent/plan.yaml', '.eda-agent/modules/u1/circuit.yaml',
    '.eda-agent/pcb/top.epcb', '.eda-agent/history/note.txt',
  ];
  const ignored = [
    'local-only.txt', '.tmp/artifact.yml', 'nested/debug.log', 'nested/.DS_Store', 'Thumbs.db',
    '.eda-agent/cache/current.json',
  ];
  await Promise.all([...retained, ...ignored].map(file => write(project, file, file)));
  await ensureProjectGitignore(project);
  const firstIgnore = await fs.readFile(gitignore, 'utf8');
  assert.match(firstIgnore, /^local-only\.txt\r\n/);
  await ensureProjectGitignore(project);
  assert.equal(await fs.readFile(gitignore, 'utf8'), firstIgnore);
  const initial = await initProjectGit(project, 'initial circuit');
  assert.equal(initial.initialized, true);
  assert.equal(initial.alreadyGit, false);
  assert.match(initial.commitHash, /^[a-f\d]{40,64}$/);
  assert.ok(initial.branch);
  assert.equal(await git(project, 'log', '-1', '--format=%s'), 'initial circuit');
  const tracked = (await git(project, 'ls-files')).split('\n');
  for (const file of retained) assert.ok(tracked.includes(file), file);
  for (const file of ignored) assert.ok(!tracked.includes(file), file);
  assert.deepEqual(await initProjectGit(project), { ...initial, initialized: false, alreadyGit: true });
  const blob = 'X'.repeat(4096);
  const uri = 'data:image/png;base64,' + blob;
  await write(project, '.eda-agent/sessions/z.jsonl', JSON.stringify({ text: 'second session' }) + '\n');
  await write(project, '.eda-agent/sessions/a.jsonl', [
    JSON.stringify({ role: 'assistant', content: [{ text: '保留决策理由' }, { data: blob, base64: blob, image_url: blob }] }),
    JSON.stringify({ text: '图纸 ' + uri + ' 文字', small: { data: 'aGk=' } }),
    '{unfinished',
  ].join('\n'));
  const digest = await archiveSessionDigest(project);
  assert.equal(digest.entryCount, 3);
  assert.equal(digest.strippedImages, 4);
  const checkpoint = await createCheckpoint(project, { message: 'snapshot decision' });
  assert.equal(checkpoint.committed, true);
  assert.notEqual(checkpoint.commitHash, initial.commitHash);
  assert.deepEqual(checkpoint.changedFiles, ['.eda-agent/history/sessions-digest.jsonl']);
  assert.equal(checkpoint.digestEntries, 3);
  const stored = await git(project, 'show', 'HEAD:.eda-agent/history/sessions-digest.jsonl');
  assert.equal(stored.includes(blob), false);
  assert.deepEqual(stored.split('\n').map(JSON.parse), [
    { role: 'assistant', content: [
      { text: '保留决策理由' },
      { data: '[omitted-binary:4096B]', base64: '[omitted-binary:4096B]', image_url: '[omitted-binary:4096B]' },
    ] },
    { text: `图纸 [omitted-binary:${uri.length}B] 文字`, small: { data: 'aGk=' } },
    { text: 'second session' },
  ]);
  assert.deepEqual(await getProjectGitStatus(project), {
    isGit: true, branch: initial.branch, commitHash: checkpoint.commitHash, dirty: false,
    changedCount: 0, commitCount: 2, hasAgentDir: true,
  });
  assert.deepEqual(await createCheckpoint(project), {
    committed: false, commitHash: checkpoint.commitHash, digestEntries: 3, changedFiles: [],
  });
});

test('first checkpoint uses one commit and worktree storage is isolated from APP_PROJECT_DIR', async t => {
  const root = await tempDir(t);
  const project = path.join(root, 'client', 'projects', 'board.eprj3');
  const piAgentDir = path.join(root, 'daemon', 'pi-home');
  const projectKey = process.platform === 'win32' ? project.replace(/\\/g, '/').toLowerCase() : project;
  const hash = createHash('sha1').update(projectKey).digest('hex').slice(0, 12);
  assert.equal(resolveWorktreesRoot(piAgentDir, project), path.join(root, 'daemon', 'worktrees', hash));
  assert.equal(resolveWorktreesRoot(piAgentDir, project + path.sep), resolveWorktreesRoot(piAgentDir, project));
  assert.ok(path.relative(path.dirname(project), resolveWorktreesRoot(piAgentDir, project)).startsWith('..' + path.sep));
  await write(project, 'board.eprj3');
  const checkpoints = await Promise.all([
    createCheckpoint(project, { includeSessionDigest: false, message: 'first checkpoint' }),
    createCheckpoint(project, { includeSessionDigest: false, message: 'other checkpoint' }),
  ]);
  assert.equal(checkpoints.filter(result => result.committed).length, 1);
  assert.equal(checkpoints[0].commitHash, checkpoints[1].commitHash);
  assert.equal(await git(project, 'log', '-1', '--format=%s'),
    checkpoints[0].committed ? 'first checkpoint' : 'other checkpoint');
  assert.equal((await getProjectGitStatus(project)).commitCount, 1);
  await assert.rejects(fs.stat(path.join(project, '.eda-agent')), { code: 'ENOENT' });
});

test('export runs sequentially, exposes progress and persists backups matched by UUID or name', async t => {
  const root = await tempDir(t);
  const piAgentDir = path.join(root, 'pi-home');
  const uuid = '1234567890abcd';
  const original = path.join(root, 'workspaces', 'uuid-match');
  await write(original, '.eda-project.json', JSON.stringify({ uuid, name: 'Previous name' }));
  await write(original, '.eda-agent/plan.yaml', 'legacy plan');
  const backupShadow = path.join(root, 'workspaces', 'other');
  await write(backupShadow, '.eda-project.json', JSON.stringify({ uuid: 'backup-id', name: '  Backup Board ' }));
  await write(backupShadow, '.eda-agent/modules/test/circuit.yaml', 'legacy circuit');
  const backup = await write(root, 'online-projects-backup/backup-id/2026-12-12.zip', 'original backup');
  const custom = await write(root, 'manual/Local Board.EPRO2', 'local project');
  await write(root, 'manual/readme.txt', 'keep');
  const calls = [];
  let finishFirst;
  let startedFirst;
  const firstStarted = new Promise(resolve => { startedFirst = resolve; });
  const bytes = Buffer.from('exported project');
  const bridge = {
    async callEda(method, args, timeout) {
      calls.push(args[0]);
      assert.equal(method, 'sys_FileManager.getProjectFileByProjectUuid');
      assert.ok(timeout >= 45000);
      if (args[0] === uuid) {
        assert.deepEqual(args, [uuid, 'Board_A', undefined, 'epro2']);
        await new Promise(resolve => { finishFirst = resolve; startedFirst(); });
      }
      if (args[0] === 'failure') throw new Error('export failed');
      return { __edaBlob: true, base64: bytes.toString('base64'), name: 'ignored.epro2', size: bytes.length };
    },
  };
  const getEdaEnvironment = async (_refresh, options) => {
    assert.equal(options.diskOnly, true);
    return { runMode: 'online', configPaths: { APP_PROJECT_DIR: [path.join(root, 'projects')] } };
  };
  const migration = createMigrationService({ piAgentDir, bridge, getEdaEnvironment });
  const promise = migration.exportOnlineProjects([
    { uuid, name: 'Board/A', teamName: 'Design' }, { uuid: 'failure', name: 'Fails' },
    { uuid: 'success', name: 'Second board' },
  ]);
  await firstStarted;
  try {
    const state = await migration.getState();
    assert.deepEqual(calls, [uuid]);
    assert.equal(state.runMode, 'online');
    assert.equal(state.targetDefaultDir, path.join(root, 'projects'));
    assert.equal(state.activeJob.status, 'running');
    assert.equal(state.activeJob.currentItem, 'Board/A');
    assert.equal(state.activeJob.completed, 0);
    assert.deepEqual(state.manifest, []);
  } finally {
    finishFirst();
  }
  const exported = await promise;
  assert.deepEqual(exported.summary, { total: 3, succeeded: 2, failed: 1 });
  assert.equal(exported.results[1].error, 'export failed');
  assert.deepEqual(calls, [uuid, 'failure', 'success']);
  const [exportedItem, secondItem] = exported.manifest;
  assert.equal(path.basename(exportedItem.filePath), 'Board_A_12345678.epro2');
  assert.deepEqual(await fs.readFile(exportedItem.filePath), bytes);
  assert.equal(exportedItem.legacyShadowPath, original);
  assert.equal(exportedItem.hasLegacyAgentDir, true);
  assert.equal(exportedItem.sourceTeamName, 'Design');
  const foreignFile = await write(path.dirname(exportedItem.filePath), 'manual.epro2', 'user file');
  const onlineBackups = [{ name: 'backup board', zipPath: backup }];
  const staged = await migration.stageBackups({ items: onlineBackups, customDir: path.dirname(custom) });
  assert.equal(staged.stagedCount, 2);
  const backupItem = staged.manifest.find(item => item.filePath === backup);
  assert.equal(backupItem.legacyShadowPath, backupShadow);
  assert.equal(backupItem.sourceUuid, 'backup-id');
  assert.equal(backupItem.hasLegacyAgentDir, true);
  assert.equal(staged.manifest.find(item => item.filePath === custom).sourceType, 'local-epro2');
  const reloaded = createMigrationService({ piAgentDir, bridge, getEdaEnvironment });
  assert.deepEqual(await reloaded.stageBackups({ items: onlineBackups }), { stagedCount: 0, manifest: staged.manifest });
  const partial = await reloaded.clearStaging({ ids: [exportedItem.id, backupItem.id] });
  assert.deepEqual(partial.manifest.map(item => item.filePath), [secondItem.filePath, custom]);
  await assert.rejects(fs.stat(exportedItem.filePath), { code: 'ENOENT' });
  const cleared = await reloaded.clearStaging({ clearAll: true });
  assert.deepEqual(cleared.manifest, []);
  await assert.rejects(fs.stat(secondItem.filePath), { code: 'ENOENT' });
  assert.equal(await fs.readFile(backup, 'utf8'), 'original backup');
  assert.equal(await fs.readFile(custom, 'utf8'), 'local project');
  assert.equal(await fs.readFile(foreignFile, 'utf8'), 'user file');
  const manifestPath = path.join(root, 'migration-staging', 'manifest.json');
  assert.deepEqual(JSON.parse(await fs.readFile(manifestPath, 'utf8')), []);
});

test('import rejects online mode, skips or isolates collisions, copies assets and initializes Git', async t => {
  const root = await tempDir(t);
  const piAgentDir = path.join(root, 'pi-home');
  const target = path.join(root, 'eda-projects');
  const name = 'Power Board';
  const uuid = 'online-uuid';
  const shadow = path.join(root, 'workspaces', uuid);
  await write(shadow, '.eda-project.json', JSON.stringify({ uuid, name }));
  await write(shadow, '.eda-agent/plan.yaml', 'legacy plan');
  await write(shadow, '.eda-agent/modules/power/circuit.yaml', 'legacy design');
  const backup = await write(root, 'online-projects-backup/online-uuid/backup.zip', 'backup bytes');
  const existing = await write(target, 'Power Board/Power Board.eprj3', 'old project');
  await write(target, 'Power Board_2/preserve.txt', 'already occupied');
  const uses = [];
  const bridge = {
    async evalScript(script, args, timeout) {
      assert.ok(timeout >= 45000);
      uses.push(args);
      const eda = {
        sys_FileSystem: { readFileFromFileSystem: async file => {
          assert.equal(file, backup);
          if (path.basename(args.folderPath) === 'Power Board_4') {
            return new File([await fs.readFile(file)], path.basename(file));
          }
          throw new Error('direct path reading failed');
        } },
        sys_FileManager: { importProjectByProjectFile: async (file, type, props, options) => {
          assert.ok(file instanceof File);
          assert.equal(file.name, 'backup.zip');
          assert.equal(await file.text(), 'backup bytes');
          assert.equal(type, 'JLCEDA Pro');
          assert.equal(props, undefined);
          assert.deepEqual(options, { operation: 'Offline Client Local Path', folderPath: args.folderPath, fileFormat: 'eprj3' });
          const projectDir = path.join(options.folderPath, 'Power Board.eprj3');
          await write(projectDir, 'Power Board.eprj3', 'new project');
          await write(projectDir, '.eda-agent/plan.yaml', 'existing local plan');
          await write(projectDir, '.eda-agent/.eda-project.json', '{"localKey":true}');
          return { friendlyName: name };
        } },
      };
      return new AsyncFunction('eda', '__CLI__', script)(eda, { args });
    },
  };
  let mode = 'online';
  const migration = createMigrationService({ piAgentDir, bridge, getEdaEnvironment: async refresh => {
    assert.equal(refresh, true);
    return { runMode: mode, configPaths: { APP_PROJECT_DIR: [target] } };
  } });
  const staged = await migration.stageBackups({ items: [{ name: uuid, zipPath: backup }] });
  const [item] = staged.manifest;
  assert.equal(item.name, name);
  await assert.rejects(migration.importStagedToEprj3({ targetFolderPath: target }), {
    message: '当前嘉立创 EDA 仍处于全在线模式，请先在客户端设置中切换为半离线模式并重启，再执行批量导入',
  });
  mode = 'half_offline';
  const skipped = await migration.importStagedToEprj3({ targetFolderPath: target, conflictPolicy: 'skip' });
  assert.deepEqual(skipped.summary, { total: 1, succeeded: 0, failed: 0, skipped: 1 });
  assert.equal(skipped.manifest[0].status, 'skipped');
  assert.equal(uses.length, 0);
  const imported = await migration.importStagedToEprj3({ targetFolderPath: target, conflictPolicy: 'rename' });
  assert.deepEqual(imported.summary, { total: 1, succeeded: 1, failed: 0, skipped: 0 });
  const [result] = imported.results;
  const importedDir = path.join(target, 'Power Board_3', 'Power Board.eprj3');
  assert.equal(result.importedDirPath, importedDir);
  assert.equal(result.copiedAgentDir, true);
  assert.equal(result.gitInitialized, true);
  assert.equal(await fs.readFile(existing, 'utf8'), 'old project');
  assert.equal(await fs.readFile(path.join(importedDir, '.eda-agent/plan.yaml'), 'utf8'), 'existing local plan');
  assert.equal(await git(importedDir, 'show', 'HEAD:.eda-agent/modules/power/circuit.yaml'), 'legacy design');
  const meta = JSON.parse(await git(importedDir, 'show', 'HEAD:.eda-agent/.eda-project.json'));
  assert.deepEqual(meta, { localKey: true, mode: 'half_offline', name, migratedFromUuid: uuid,
    migratedAt: imported.manifest[0].importedAt });
  assert.equal(await git(importedDir, 'log', '-1', '--format=%s'), 'chore: migrate from EasyEDA Pro online project');
  assert.equal(imported.manifest[0].status, 'imported');
  assert.equal(imported.manifest[0].importedDirPath, importedDir);
  assert.equal(uses.length, 2);
  assert.equal(uses[0].base64, undefined);
  assert.equal(Buffer.from(uses[1].base64, 'base64').toString(), 'backup bytes');
  assert.equal((await migration.importStagedToEprj3({ targetFolderPath: target })).summary.total, 0);
  const again = await migration.importStagedToEprj3({
    ids: [item.id], targetFolderPath: target, conflictPolicy: 'rename', copyLegacyAgentDir: false, initGit: false,
  });
  assert.equal(again.results[0].importedDirPath, path.join(target, 'Power Board_4', 'Power Board.eprj3'));
  assert.equal(again.results[0].copiedAgentDir, false);
  assert.equal(again.results[0].gitInitialized, false);
  assert.equal(uses.length, 3);
  assert.equal(uses[2].base64, undefined);
});

test('migrationService exports and imports >4MB projects in IPC-safe chunks', async t => {
  const root = await tempDir(t);
  const piAgentDir = path.join(root, 'pi-home');
  const target = path.join(root, 'projects');
  await fs.mkdir(piAgentDir, { recursive: true });
  await fs.mkdir(target, { recursive: true });

  // 3.6 MB binary payload -> ~4.8 MB base64 (> 4,194,304 byte IPC frame limit)
  const largePayload = Buffer.alloc(3_600_000);
  for (let i = 0; i < largePayload.length; i++) largePayload[i] = (i * 31) & 0xff;

  let maxFrameBytes = 0;
  let importedFileBytes = null;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const bridge = {
    async callEda() {
      throw new Error('should use evalScript chunked transfer');
    },
    async evalScript(script, args) {
      const argFrame = Buffer.byteLength(JSON.stringify(args), 'utf8');
      maxFrameBytes = Math.max(maxFrameBytes, argFrame);
      assert.ok(argFrame < 3_500_000, `request frame too large: ${argFrame}`);
      const eda = {
        sys_FileManager: {
          getProjectFileByProjectUuid: async () => new File([largePayload], 'BigBoard.epro2'),
          importProjectByProjectFile: async (file, _type, _props, options) => {
            importedFileBytes = Buffer.from(await file.arrayBuffer());
            const dir = path.join(options.folderPath, 'BigBoard');
            await write(dir, 'BigBoard.eprj3', '{"name":"BigBoard"}');
            return { friendlyName: 'BigBoard' };
          },
        },
        sys_FileSystem: {
          readFileFromFileSystem: async () => {
            throw new Error('force chunked upload fallback');
          },
        },
      };
      const out = await new AsyncFunction('eda', '__CLI__', script)(eda, { args });
      const resFrame = Buffer.byteLength(JSON.stringify(out), 'utf8');
      maxFrameBytes = Math.max(maxFrameBytes, resFrame);
      assert.ok(resFrame < 3_500_000, `response frame too large: ${resFrame}`);
      return out;
    },
  };

  const migration = createMigrationService({
    piAgentDir,
    bridge,
    getEdaEnvironment: async () => ({ runMode: 'half_offline', configPaths: { APP_PROJECT_DIR: [target] } }),
  });

  const exported = await migration.exportOnlineProjects([{ uuid: 'big-uuid-1234', name: 'BigBoard' }]);
  assert.deepEqual(exported.summary, { total: 1, succeeded: 1, failed: 0 });
  const stagedFile = exported.manifest[0].filePath;
  const savedBytes = await fs.readFile(stagedFile);
  assert.equal(savedBytes.length, largePayload.length);
  assert.equal(Buffer.compare(savedBytes, largePayload), 0);

  const imported = await migration.importStagedToEprj3({
    targetFolderPath: target,
    conflictPolicy: 'skip',
    copyLegacyAgentDir: false,
    initGit: false,
  });
  assert.deepEqual(imported.summary, { total: 1, succeeded: 1, skipped: 0, failed: 0 });
  assert.ok(importedFileBytes && Buffer.compare(importedFileBytes, largePayload) === 0);
  assert.ok(maxFrameBytes > 1_500_000 && maxFrameBytes < 2_500_000);
});
