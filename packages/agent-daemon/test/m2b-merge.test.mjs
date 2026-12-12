import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createMergeService } from '../dist/tools/eprj3MergeService.js';
import { createMigrationService } from '../dist/tools/migrationService.js';
import { initProjectGit } from '../dist/tools/eprj3WorkspaceService.js';

const exec = promisify(execFile);

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-m2b-merge-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function write(root, relativePath, data) {
  const file = path.join(root, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
  return file;
}

async function git(cwd, ...args) {
  return (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
}

function record(type, id, inner, fields = {}) {
  return JSON.stringify({ type, id, ...fields }) + '||' + JSON.stringify(inner) + '|';
}

const docHead = (docType, uuid, metadata = {}) => record('DOCHEAD', undefined, { docType, uuid, ...metadata });

function sch(uuid, options = {}) {
  const lines = [
    docHead('SCH_PAGE', uuid, options.noise ? { updateTime: 1717171717 } : {}),
    record('COMPONENT', 'r1', { x: 1, y: 2, angle: 0 }),
    record('ATTR', 'a1', { key: 'Designator', value: 'R1', parentId: 'r1' }),
  ];
  return lines.join('\n') + '\n';
}

function pcb(uuid, options = {}) {
  const lines = [
    docHead('PCB', uuid),
    record('COMPONENT', 'u1', { x: 10, y: 50, angle: 0, layerId: 1 }),
    record('ATTR', 'a1', { key: 'Designator', value: 'U1', parentId: 'u1' }),
    record('BOARD_OUTLINE', 'o1', { startX: 0, startY: 0, endX: 100, endY: 60 }),
  ];
  if (options.extra) lines.push(record('VIA', 'via1', { netName: 'GND', centerX: 40, centerY: 60 }));
  return lines.join('\n') + '\n';
}

function indexOf(profile) {
  return JSON.stringify({ name: 'Board', profile }, null, 2) + '\n';
}

const LOCAL_PROFILE = {
  boards: { b1: { title: 'B1', zIndex: 1 } },
  schematics: { s1: { name: 'Main', board: 'b1' } },
  sheets: {
    p1: { schematic_uuid: 's1', title: 'P1', zIndex: 1 },
    pLocal: { schematic_uuid: 's1', title: 'LocalOnly', zIndex: 2 },
  },
  pcbs: { pcb1: { board: 'b1', title: 'Board' } },
  panels: {},
};

const INCOMING_PROFILE = {
  boards: { b1: { title: 'B1', zIndex: 1 } },
  schematics: { s1: { name: 'Main', board: 'b1' } },
  sheets: {
    p1: { schematic_uuid: 's1', title: 'P1', zIndex: 1 },
    pNew: { schematic_uuid: 's1', title: 'P2', zIndex: 2 },
  },
  pcbs: {
    pcb1: { board: 'b1', title: 'Board' },
    pcbNew: { board: 'b1', title: 'New' },
  },
  panels: {},
};

async function writeLocalProject(dir) {
  await write(dir, 'board.eprj3', indexOf(LOCAL_PROFILE));
  await write(dir, 'sch/Main/P1.esch2', sch('p1'));
  await write(dir, 'sch/Main/LocalOnly.esch2', sch('pLocal'));
  await write(dir, 'sch/Main/Main.ecfg', '{"cfg":1}\n');
  await write(dir, 'pcb/Board.epcb2', pcb('pcb1'));
  return dir;
}

async function writeIncomingProject(dir) {
  await write(dir, 'board.eprj3', indexOf(INCOMING_PROFILE));
  await write(dir, 'sch/Main/P1.esch2', sch('p1', { noise: true }));
  await write(dir, 'sch/Main/P2.esch2', sch('pNew'));
  await write(dir, 'sch/Main/Main.ecfg', '{"cfg":1}\n');
  await write(dir, 'pcb/Board.epcb2', pcb('pcb1', { extra: true }));
  await write(dir, 'pcb/New.epcb2', pcb('pcbNew'));
  return dir;
}

async function makeSession(t, options = {}) {
  const root = await tempDir(t);
  const stagingDir = path.join(root, 'daemon', 'migration-staging');
  const service = createMergeService({ stagingDir });
  const localDir = await writeLocalProject(path.join(root, 'projects', 'board.eprj3'));
  const prepared = await service.prepareSession();
  const incomingDir = path.join(prepared.incomingDir, 'board.eprj3');
  await (options.writeIncoming ?? writeIncomingProject)(incomingDir);
  const session = await service.createSession({
    id: prepared.id,
    itemId: 'item-1',
    name: 'Board',
    source: 'Board.epro2',
    localDir,
    incomingDir,
  });
  return { root, stagingDir, service, localDir, incomingDir, session };
}

test('compare classifies four states and treats save noise as identical', async t => {
  const { service, session } = await makeSession(t);
  const comparison = await service.compare(session.id);
  const files = new Map(comparison.files.map(file => [file.relPath, file]));

  // Only the save round-trip metadata differs: identical, with the noise counted.
  assert.equal(files.get('sch/Main/P1.esch2').status, 'identical');
  assert.equal(files.get('sch/Main/P1.esch2').noiseOnly, true);
  assert.equal(files.get('sch/Main/P1.esch2').semanticSummary.noiseFilteredCount, 1);
  assert.equal(files.get('sch/Main/Main.ecfg').status, 'identical');
  assert.equal(files.get('sch/Main/Main.ecfg').noiseOnly, false);

  assert.equal(files.get('pcb/Board.epcb2').status, 'changed');
  assert.equal(files.get('pcb/Board.epcb2').semanticSummary.added, 1);
  assert.equal(files.get('board.eprj3').status, 'changed');
  assert.equal(files.get('sch/Main/LocalOnly.esch2').status, 'only-local');
  assert.equal(files.get('sch/Main/P2.esch2').status, 'only-incoming');
  assert.equal(files.get('pcb/New.epcb2').status, 'only-incoming');

  assert.deepEqual(comparison.counts, { changed: 2, onlyLocal: 1, onlyIncoming: 2, identical: 2 });
  assert.equal(comparison.total, 7);
  assert.equal(comparison.truncated, false);
  assert.equal(comparison.sessionId, session.id);
  assert.equal(comparison.status, 'ready');
});

test('sessions validate their inputs and default to keeping the local side', async t => {
  const { service, session, localDir } = await makeSession(t);

  await assert.rejects(service.getSession('missing'), TypeError);
  await assert.rejects(service.compare('missing'), TypeError);
  await assert.rejects(service.fileDiff('missing', 'pcb/Board.epcb2'), TypeError);
  await assert.rejects(service.readFile(session.id, '../escape.esch2', 'local'), TypeError);
  await assert.rejects(service.readFile(session.id, 'notes.txt', 'local'), TypeError);

  const local = await service.readFile(session.id, 'pcb/Board.epcb2', 'local');
  assert.equal(local.exists, true);
  assert.match(local.content, /DOCHEAD/);
  const missing = await service.readFile(session.id, 'sch/Main/LocalOnly.esch2', 'incoming');
  assert.equal(missing.exists, false);
  assert.equal(missing.content, null);

  const diff = await service.fileDiff(session.id, 'pcb/Board.epcb2');
  assert.equal(diff.status, 'changed');
  assert.equal(diff.localExists, true);
  assert.equal(diff.incomingExists, true);
  assert.equal(diff.diff.kind, 'eda-semantic');

  await assert.rejects(service.apply(session.id, { choices: { 'nope.esch2': 'incoming' } }), TypeError);
  await assert.rejects(service.apply(session.id, { choices: { 'pcb/Board.epcb2': 'both' } }), TypeError);
  assert.equal(await fs.readFile(path.join(localDir, 'pcb/Board.epcb2'), 'utf8'), pcb('pcb1'));

  // No choices at all: only-incoming files are added, changed files keep the local side.
  const applied = await service.apply(session.id);
  assert.deepEqual([...applied.applied].sort(), ['pcb/New.epcb2', 'sch/Main/P2.esch2']);
  assert.equal(await fs.readFile(path.join(localDir, 'pcb/Board.epcb2'), 'utf8'), pcb('pcb1'));
  assert.ok(await fs.stat(path.join(localDir, 'pcb/New.epcb2')));
  assert.equal(applied.gate, 'structural');
  assert.match(applied.gateNote, /未连接/);
});

test('applying a merge keeps only-local files, unions the index and leaves one commit', async t => {
  const { service, session, localDir, incomingDir } = await makeSession(t);
  await initProjectGit(localDir, 'init');

  const applied = await service.apply(session.id, {
    choices: { 'pcb/Board.epcb2': 'incoming', 'board.eprj3': 'local' },
    message: 'merge: 手工合并',
  });

  assert.deepEqual([...applied.applied].sort(), ['pcb/Board.epcb2', 'pcb/New.epcb2', 'sch/Main/P2.esch2']);
  assert.equal(applied.committed, true);
  assert.match(applied.commitHash, /^[a-f\d]{40,64}$/);
  assert.equal(applied.indexUpdated, true);
  assert.equal(applied.gate, 'structural');

  // only-local and identical files are never touched.
  assert.equal(await fs.readFile(path.join(localDir, 'sch/Main/LocalOnly.esch2'), 'utf8'), sch('pLocal'));
  assert.equal(await fs.readFile(path.join(localDir, 'sch/Main/P1.esch2'), 'utf8'), sch('p1'));
  // The picked file now matches the incoming side byte for byte.
  assert.equal(
    await fs.readFile(path.join(localDir, 'pcb/Board.epcb2'), 'utf8'),
    await fs.readFile(path.join(incomingDir, 'pcb/Board.epcb2'), 'utf8'),
  );

  const merged = JSON.parse(await fs.readFile(path.join(localDir, 'board.eprj3'), 'utf8'));
  assert.deepEqual(Object.keys(merged.profile.sheets).sort(), ['p1', 'pLocal', 'pNew']);
  assert.deepEqual(Object.keys(merged.profile.pcbs).sort(), ['pcb1', 'pcbNew']);

  assert.equal(await git(localDir, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(await git(localDir, 'status', '--porcelain'), '');
  assert.equal((await service.getSession(session.id)).status, 'merged');
  await assert.rejects(service.abort(session.id), TypeError);
});

test('an index uuid pointing at different files refuses the merge and rolls back', async t => {
  const { service, session, localDir } = await makeSession(t, {
    writeIncoming: async dir => {
      await write(dir, 'board.eprj3', indexOf({
        boards: { b1: { title: 'B1', zIndex: 1 } },
        schematics: { s1: { name: 'Main', board: 'b1' } },
        sheets: { p1: { schematic_uuid: 's1', title: 'P1x', zIndex: 1 } },
        pcbs: {},
        panels: {},
      }));
      await write(dir, 'sch/Main/P1x.esch2', sch('p1'));
    },
  });
  await initProjectGit(localDir, 'init');

  await assert.rejects(service.apply(session.id), TypeError);
  const failed = await service.getSession(session.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.lastError, /uuid/);
  await assert.rejects(fs.stat(path.join(localDir, 'sch/Main/P1x.esch2')));
  assert.equal(await git(localDir, 'status', '--porcelain'), '');
  assert.equal(await git(localDir, 'rev-list', '--count', 'HEAD'), '1');
});

test('a drawing that cannot be parsed fails the gate and restores every file', async t => {
  const { service, session, localDir } = await makeSession(t, {
    writeIncoming: async dir => {
      await writeIncomingProject(dir);
      await write(dir, 'pcb/Broken.epcb2', 'this is not a drawing\n');
      const index = JSON.parse(await fs.readFile(path.join(dir, 'board.eprj3'), 'utf8'));
      index.profile.pcbs.pcbBroken = { board: 'b1', title: 'Broken' };
      await write(dir, 'board.eprj3', JSON.stringify(index, null, 2) + '\n');
    },
  });
  await initProjectGit(localDir, 'init');

  await assert.rejects(
    service.apply(session.id, { choices: { 'pcb/Board.epcb2': 'incoming' } }),
    /无法解析/,
  );
  assert.equal((await service.getSession(session.id)).status, 'failed');
  await assert.rejects(fs.stat(path.join(localDir, 'pcb/Broken.epcb2')));
  assert.equal(await fs.readFile(path.join(localDir, 'pcb/Board.epcb2'), 'utf8'), pcb('pcb1'));
  assert.equal(await git(localDir, 'status', '--porcelain'), '');
  assert.equal(await git(localDir, 'rev-list', '--count', 'HEAD'), '1');
});

test('aborting a session removes its incoming copy', async t => {
  const { service, session, stagingDir, incomingDir } = await makeSession(t);
  await fs.stat(incomingDir);

  const aborted = await service.abort(session.id);
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.session.status, 'aborted');
  await assert.rejects(fs.stat(path.join(stagingDir, 'merge', session.id)));
  await assert.rejects(service.abort('missing'), TypeError);
});

test('the merge conflict policy creates a session without touching the local project', async t => {
  const root = await tempDir(t);
  const piAgentDir = path.join(root, 'daemon', 'pi-home');
  const stagingDir = path.join(root, 'daemon', 'migration-staging');
  const target = path.join(root, 'client', 'projects');
  const localDir = await writeLocalProject(path.join(target, 'board.eprj3'));

  const item = {
    id: 'online-export:uuid-1',
    name: 'Board',
    sourceType: 'online-export',
    sourceUuid: 'uuid-1',
    filePath: path.join(stagingDir, 'files', 'Board_uuid-1.epro2'),
    fileSize: 12,
    hasLegacyAgentDir: false,
    exportedAt: new Date().toISOString(),
    status: 'staged',
  };
  await write(stagingDir, 'files/Board_uuid-1.epro2', 'epro2-bytes');
  await write(stagingDir, 'manifest.json', JSON.stringify([item], null, 2) + '\n');

  const migration = createMigrationService({
    piAgentDir,
    bridge: {
      async callEda() {
        throw new Error('not used');
      },
      async evalScript(code, args) {
        await writeIncomingProject(path.join(args.folderPath, 'Board.eprj3'));
        return { project: { friendlyName: 'Board' } };
      },
    },
    getEdaEnvironment: async () => ({
      runMode: 'half_offline',
      configPaths: { APP_PROJECT_DIR: [target] },
    }),
  });

  const result = await migration.importStagedToEprj3({
    ids: [item.id],
    targetFolderPath: target,
    conflictPolicy: 'merge',
  });

  assert.deepEqual(result.summary, { total: 1, succeeded: 0, skipped: 1, failed: 0 });
  const [entry] = result.results;
  assert.equal(entry.status, 'skipped');
  assert.equal(entry.ok, true);
  assert.match(entry.mergeSessionId, /^ms-[0-9a-f]{10}$/);

  // The staging status enum is unchanged: the item is skipped, with the session id in lastError.
  assert.ok(['staged', 'imported', 'skipped', 'failed'].includes(result.manifest[0].status));
  assert.equal(result.manifest[0].status, 'skipped');
  assert.match(result.manifest[0].lastError, /已生成合并会话/);

  const state = await migration.getState();
  assert.equal(state.mergeSessions.length, 1);
  const session = state.mergeSessions[0];
  assert.equal(session.itemId, item.id);
  assert.equal(session.status, 'ready');
  assert.equal(session.localDir, await fs.realpath(localDir));
  assert.ok(path.relative(target, session.incomingDir).startsWith('..' + path.sep));

  // Nothing was written into the target folder.
  assert.deepEqual((await fs.readdir(target)).sort(), ['board.eprj3']);
  assert.equal(await fs.readFile(path.join(localDir, 'pcb/Board.epcb2'), 'utf8'), pcb('pcb1'));

  await migration.clearStaging({ clearAll: true });
  assert.deepEqual((await migration.getState()).mergeSessions, []);
});
