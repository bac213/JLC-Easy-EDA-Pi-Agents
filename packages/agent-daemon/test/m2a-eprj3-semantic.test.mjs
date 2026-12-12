import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeEdaFileDiff, parseEdaSourceRecords, readEprj3Tree } from '../dist/tools/eprj3SemanticService.js';
import { getProjectGitHistory, getProjectSemanticDiff, readProjectFileAtRef } from '../dist/tools/eprj3GitService.js';

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-m2a-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function write(dir, relPath, content) {
  const file = path.join(dir, relPath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

function record(type, id, inner, fields = {}) {
  return `${JSON.stringify({ type, id, ...fields })}||${JSON.stringify(inner)}|`;
}

const docHead = (docType, uuid, metadata = {}) => record('DOCHEAD', undefined, { docType, uuid, ...metadata });
const pcbPath = 'pcb/RF.epcb2';
const via = record('VIA', 'via1', { netName: 'GND', centerX: 40, centerY: 60 });
const trace = record('LINE', 'trace1', { netName: 'VCC', layerId: 1, startX: 5, endX: 25 });
const component = (x, y, angle, ticket) => record('COMPONENT', 'u1', { x, y, angle, layerId: 1 }, { ticket });
const designator = record('ATTR', 'a1', { key: 'Designator', value: 'U1', parentId: 'u1' });
const value = val => record('ATTR', 'a2', { key: 'Value', value: val, parentId: 'u1' });
const drawing = (x, y, angle, ticket, extra) => [
  docHead('PCB', 'rf', { updateTime: ticket * 100, client: `client${ticket}` }),
  component(x, y, angle, ticket), designator, value('10k'), extra, '',
].join('\n');

test('reads the native board and sheet order and recovers unregistered drawings and blueprints', async t => {
  const dir = await tempDir(t);
  assert.deepEqual(await readEprj3Tree(dir), {
    isEprj3: false, projectName: path.basename(dir), indexRelPath: null,
    boards: [], orphanSchematics: [], orphanPcbs: [], panels: [], docs: [],
  });
  await write(dir, 'Radio.eprj3', JSON.stringify({
    name: '无线电',
    profile: {
      boards: { rf: { title: 'RF', zIndex: 2 }, ui: { uuid: 'ui', title: 'UI', zIndex: 1 } },
      schematics: {
        ui1: { name: 'Display', board: 'ui' },
        ui2: { name: 'Keys', board: 'ui' },
        rf1: { name: 'Radio', board: 'rf' },
        free: { name: 'Standalone' },
      },
      sheets: {
        s2: { schematic_uuid: 'ui1', title: 'P2', zIndex: 20 },
        s1: { schematic_uuid: 'ui1', title: 'P1', zIndex: 10 },
        s3: { schematic_uuid: 'ui2', title: 'P1', zIndex: 1 },
        s4: { schematic_uuid: 'rf1', title: 'TX', zIndex: 1 },
        s5: { schematic_uuid: 'free', title: 'Missing' },
      },
      pcbs: { rfpcb: { board: 'rf', title: 'PCB2' }, detached: { title: 'PCB2_1' } },
      panels: { panel1: { title: 'Panel1' } },
    },
  }));
  await Promise.all([
    'sch/Display/P1.esch2', 'sch/Display/P2.esch2', 'sch/Keys/P1.esch2', 'sch/old/tx.ESCH2',
    'sch/Extras/Spare.esch2', 'sch/Loose.esch2', 'pcb/PCB2.epcb2', 'pcb/old/pcb2_1.EPCB2',
    'pcb/Extra.epcb2', 'panel/Panel1.epan2',
    'README.md', 'docs/design.yaml', '.eda-agent/plan.yaml', '.eda-agent/modules/rf/circuit.yml',
    '.git/hidden.md', 'docs/node_modules/hidden.md', '.tmp/hidden.yml',
  ].map(relPath => write(dir, relPath, '图纸')));

  const tree = await readEprj3Tree(dir);
  assert.equal(tree.projectName, '无线电');
  assert.equal(tree.indexRelPath, 'Radio.eprj3');
  assert.deepEqual(tree.boards.map(board => board.title), ['UI', 'RF']);
  assert.deepEqual(tree.boards[0].schematics.map(schematic => schematic.name), ['Display', 'Keys']);
  assert.deepEqual(tree.boards[0].schematics[0].sheets.map(sheet => `${sheet.order}. ${sheet.title}`), ['1. P1', '2. P2']);
  assert.equal(tree.boards[0].schematics[1].sheets[0].relPath, 'sch/Keys/P1.esch2');
  assert.deepEqual(tree.boards[1].schematics[0].sheets[0], {
    uuid: 's4', order: 1, title: 'TX', relPath: 'sch/old/tx.ESCH2', exists: true,
  });
  assert.deepEqual(tree.boards[1].pcbs.map(pcb => pcb.title), ['PCB2']);
  assert.deepEqual(tree.orphanPcbs.map(({ title, relPath }) => [title, relPath]), [
    ['PCB2_1', 'pcb/old/pcb2_1.EPCB2'], ['Extra', 'pcb/Extra.epcb2'],
  ]);
  assert.deepEqual(tree.orphanSchematics.flatMap(schematic => schematic.sheets.map(sheet => [sheet.relPath, sheet.exists])), [
    ['sch/Standalone/Missing.esch2', false], ['sch/Extras/Spare.esch2', true], ['sch/Loose.esch2', true],
  ]);
  assert.deepEqual(tree.panels, [{ uuid: 'panel1', title: 'Panel1', relPath: 'panel/Panel1.epan2', exists: true }]);
  assert.deepEqual(Object.fromEntries(tree.docs.map(doc => [doc.relPath, doc.kind])), {
    'README.md': 'markdown', 'docs/design.yaml': 'yaml', '.eda-agent/plan.yaml': 'plan',
    '.eda-agent/modules/rf/circuit.yml': 'circuit',
  });
  assert.ok(tree.docs.every(doc => doc.size === Buffer.byteLength('图纸') && Number.isFinite(Date.parse(doc.updatedAt))));
});

test('ignores save metadata and recognizes movements, routes, vias and component attributes', () => {
  const base = drawing(10, 50, 0, 1, via);
  const noise = computeEdaFileDiff(base, drawing(10, 50, 0, 2, via), pcbPath);
  assert.equal(noise.kind, 'eda-semantic');
  assert.deepEqual(noise.changes, []);
  assert.deepEqual(noise.summary, {
    added: 0, removed: 0, moved: 0, modified: 0, unchanged: 3, noiseFilteredCount: 2,
    byCategory: { component: 0, routing: 0, net: 0, copper: 0, board: 0, annotation: 0, other: 0 },
  });

  const diff = computeEdaFileDiff(base, drawing(130, 10, 90, 2, trace), pcbPath);
  assert.deepEqual([diff.summary.added, diff.summary.removed, diff.summary.moved, diff.summary.modified], [1, 1, 1, 0]);
  assert.deepEqual(diff.changes.map(item => [
    item.id, item.changeType, item.category, item.designator, item.net, item.layer, item.delta, item.summary,
  ]), [
    ['u1', 'moved', 'component', 'U1', undefined, 1, { dx: 120, dy: -40, dRot: 90 }, 'U1 移动 (dx +120, dy -40 mil, 旋转 +90°)'],
    ['via1', 'removed', 'routing', undefined, 'GND', undefined, undefined, '删除过孔 [GND]'],
    ['trace1', 'added', 'routing', undefined, 'VCC', 1, undefined, '新增走线 [VCC] (层 1)'],
  ]);
  const revalued = computeEdaFileDiff(base, base.replace(value('10k'), value('22k')), pcbPath);
  assert.deepEqual(revalued.changes.map(item => [item.category, item.changeType, item.summary]), [
    ['component', 'modified', '修改元件 U1 (层 1) (22k)'],
  ]);
});

test('scopes primitive IDs to each DOCHEAD and summarizes embedded library edits', () => {
  const doc = (libraryPin, ticket, wire) => [
    docHead('SYMBOL', 'embedded'),
    record('COMPONENT', 'e1', { x: libraryPin, y: 0, rotation: 0 }, { ticket }),
    'corrupt record', '',
    docHead('SCH_PAGE', 'main'),
    record('COMPONENT', 'e1', { y: 0, x: 0, rotation: 0, attrs: { updated_at: ticket } }),
    record('ATTR', 'e1', { key: 'Designator', value: 'R12' }),
    record('TEXT', 'e2', { text: 'Design || description' }),
    ...wire,
  ].join('\r\n');
  const base = doc(1, 1, []);
  const head = doc(2, 2, [
    record('WIRE', 'w1', {}),
    record('ATTR', 'w1-net', { parentId: 'w1', key: 'NET', value: 'VCC' }),
    record('LINE', 'segment', { lineGroup: 'w1', startX: 0, endX: 50 }),
  ]);
  assert.deepEqual(parseEdaSourceRecords('\uFEFF' + head).map(({ docType, records }) => [docType, records.length]), [
    ['SYMBOL', 2], ['SCH_PAGE', 7],
  ]);
  const diff = computeEdaFileDiff(base, head, 'sch/Test/P1.esch2');
  assert.equal(diff.summary.noiseFilteredCount, 1);
  assert.deepEqual(diff.changes.map(item => [item.id, item.category, item.primitiveType, item.changeType, item.net]), [
    ['embedded', 'other', 'SYMBOL', 'modified', undefined],
    ['w1', 'routing', 'WIRE', 'added', 'VCC'],
    ['segment', 'routing', 'LINE', 'added', 'VCC'],
  ]);
  const duplicate = record('NET', '["NET","SCLK"]', { retLine: true });
  const second = record('NET', ['NET', 'SCLK'], { retLine: false });
  assert.deepEqual(computeEdaFileDiff(`${duplicate}\n${second}`, `${second}\n${duplicate}`, 'test.epcb2').changes, []);
});

test('builds a contextual text diff with complete counts and a 400-line display limit', () => {
  const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('');
  const updated = text.replace('line 4\n', 'line 4 updated\n').replace('line 25\n', 'line 25 updated\n');
  const diff = computeEdaFileDiff(text, updated, 'README.md');
  assert.equal(diff.kind, 'text');
  assert.equal(diff.textDiff.addedLines, 2);
  assert.equal(diff.textDiff.removedLines, 2);
  assert.equal(diff.textDiff.unified.split('\n').filter(line => line.startsWith('@@ ')).length, 2);
  assert.match(diff.textDiff.unified, /-line 4\n\+line 4 updated/);
  const large = computeEdaFileDiff('', 'added\n'.repeat(1000), 'plan.yaml').textDiff;
  assert.equal(large.addedLines, 1000);
  assert.equal(large.removedLines, 0);
  assert.equal(large.unified.split('\n').length, 400);
  assert.equal(computeEdaFileDiff('broken', 'different', 'broken.esch2').kind, 'text');
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

function initGit(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'EDA 测试');
  git(dir, 'config', 'user.email', 'eda@example.test');
  git(dir, 'config', 'core.autocrlf', 'false');
}

function snapshot(dir, message, parent) {
  git(dir, 'add', '-A');
  const tree = git(dir, 'write-tree');
  const hash = git(dir, 'commit-tree', tree, '-m', message, ...(parent ? ['-p', parent] : []));
  git(dir, 'update-ref', 'HEAD', hash);
  return hash;
}

test('reads Git history, worktree and historical diffs, and historical file contents', async t => {
  const parent = await tempDir(t);
  const dir = path.join(parent, 'Radio');
  await fs.mkdir(dir);
  assert.deepEqual(await getProjectGitHistory(dir), { isGit: false, branch: null, headHash: null, dirty: false, commits: [] });
  initGit(dir);
  assert.deepEqual(await getProjectGitHistory(dir), { isGit: true, branch: 'main', headHash: null, dirty: false, commits: [] });

  const initialPcb = drawing(10, 50, 0, 1, via);
  await write(dir, pcbPath, initialPcb);
  await write(dir, 'README.md', '初始说明\n');
  await write(dir, 'sch/P1.esch2', docHead('SCH_PAGE', 'sch'));
  const unborn = await getProjectSemanticDiff(dir);
  assert.equal(unborn.baseRef, null);
  assert.deepEqual(unborn.files.map(file => [file.relPath, file.gitStatus]), [
    ['README.md', 'A'], [pcbPath, 'A'], ['sch/P1.esch2', 'A'],
  ]);
  const initial = snapshot(dir, 'Initial design');
  await write(dir, pcbPath, drawing(130, 10, 90, 2, trace));
  await write(dir, '.eda-agent/history/sessions-digest.jsonl', '{}\n');
  await write(dir, 'docs/电路.yml', 'gain: 42\n');
  await fs.rename(path.join(dir, 'README.md'), path.join(dir, 'Guide.md'));
  const revised = snapshot(dir, 'Route RF', initial);
  const head = snapshot(dir, 'No file changes', revised);

  const history = await getProjectGitHistory(dir);
  assert.equal(history.headHash, head);
  assert.equal(history.branch, 'main');
  assert.equal(history.dirty, false);
  assert.deepEqual(history.commits.map(commit => [
    commit.message, commit.filesChanged, commit.hasSessionDigest, commit.edaSummary,
  ]), [
    ['No file changes', 0, false, { schFiles: 0, pcbFiles: 0, docFiles: 0, otherFiles: 0 }],
    ['Route RF', 4, true, { schFiles: 0, pcbFiles: 1, docFiles: 2, otherFiles: 1 }],
    ['Initial design', 3, false, { schFiles: 1, pcbFiles: 1, docFiles: 1, otherFiles: 0 }],
  ]);
  const revision = history.commits[1];
  assert.equal(revision.author, 'EDA 测试');
  assert.ok(revision.hash.startsWith(revision.shortHash));
  assert.ok(Number.isFinite(Date.parse(revision.date)));
  assert.ok(revision.files.some(file => file.relPath === 'Guide.md' && file.status === 'R100'));
  assert.ok(revision.files.some(file => file.relPath === 'docs/电路.yml' && file.status === 'A'));
  assert.equal((await getProjectGitHistory(dir, 1)).commits.length, 1);

  const historic = await getProjectSemanticDiff(dir, { headRef: revised, relPath: pcbPath });
  assert.equal(historic.baseRef, `${revised}~1`);
  assert.equal(historic.headRef, revised);
  assert.deepEqual(historic.files.find(file => file.relPath === pcbPath).semanticSummary, {
    added: 1, removed: 1, moved: 1, modified: 0, noiseFilteredCount: 1,
  });
  assert.equal(historic.selectedFileDiff.changes[0].changeType, 'moved');
  const root = await getProjectSemanticDiff(dir, { headRef: initial, relPath: 'README.md' });
  assert.equal(root.baseRef, null);
  assert.equal(root.selectedFileDiff.textDiff.addedLines, 1);
  const renamed = await getProjectSemanticDiff(dir, { baseRef: initial, headRef: head, relPath: 'Guide.md' });
  assert.equal(renamed.selectedFileDiff.textDiff.unified, '');

  await write(dir, pcbPath, drawing(130, 10, 90, 3, trace));
  await write(dir, 'panel/New.epan2', docHead('PANEL', 'new-panel'));
  await write(dir, 'notes/New.yaml', 'notes: yes\n');
  await write(dir, 'ignored.bin', 'not an EDA or documentation file');
  const worktree = await getProjectSemanticDiff(dir);
  assert.equal(worktree.baseRef, 'HEAD');
  assert.equal(worktree.headRef, 'WORKTREE');
  assert.equal(worktree.selectedFileDiff.relPath, 'notes/New.yaml');
  assert.deepEqual(worktree.files.map(file => [file.relPath, file.gitStatus, file.fileType, file.noiseOnly]), [
    [pcbPath, 'M', 'pcb', true],
    ['notes/New.yaml', 'A', 'yaml', false],
    ['panel/New.epan2', 'A', 'panel', false],
  ]);
  assert.equal(worktree.files[0].semanticSummary.noiseFilteredCount, 2);
  const noise = await getProjectSemanticDiff(dir, { relPath: 'pcb\\RF.epcb2' });
  assert.equal(noise.selectedFileDiff.relPath, pcbPath);
  assert.deepEqual(noise.selectedFileDiff.changes, []);
  assert.equal((await getProjectGitHistory(dir)).dirty, true);
  const historicFile = await readProjectFileAtRef(dir, 'README.md', `${head}~2`);
  assert.deepEqual(historicFile, {
    ok: true, relPath: 'README.md', ref: `${head}~2`, exists: true, content: '初始说明\n', size: Buffer.byteLength('初始说明\n'),
  });
  assert.equal((await readProjectFileAtRef(dir, 'README.md')).exists, false);
  assert.equal((await readProjectFileAtRef(dir, 'Guide.md')).content, '初始说明\n');
  assert.equal((await readProjectFileAtRef(dir, 'pcb', revised)).exists, false);
  assert.equal((await readProjectFileAtRef(dir, pcbPath, initial)).content, initialPcb);

  for (const relPath of ['../secret.md', 'sch\\..\\secret.md', '/README.md', 'C:\\README.md', '.git/config', 'docs/.GIT/config']) {
    await assert.rejects(readProjectFileAtRef(dir, relPath), TypeError);
    await assert.rejects(readProjectFileAtRef(dir, relPath, initial), TypeError);
  }
  await assert.rejects(getProjectSemanticDiff(dir, { relPath: '../secret.md' }), TypeError);
  for (const ref of ['--help', 'HEAD:path', 'HEAD\n']) {
    await assert.rejects(readProjectFileAtRef(dir, pcbPath, ref), TypeError);
    await assert.rejects(getProjectSemanticDiff(dir, { headRef: ref }), TypeError);
  }

  await write(parent, 'outside/secret.md', 'outside project');
  await fs.symlink(path.join(parent, 'outside'), path.join(dir, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readProjectFileAtRef(dir, 'outside/secret.md'), /项目目录外/);
  await fs.symlink(path.join(dir, '.git'), path.join(dir, 'metadata'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readProjectFileAtRef(dir, 'metadata/config'), TypeError);
});

test('readEprj3Tree hides soft-deleted DELETE_DOC entries and binds duplicate titles by DOCHEAD uuid', async t => {
  const dir = await tempDir(t);
  await write(dir, 'Cam.eprj3', JSON.stringify({
    name: 'Cam',
    profile: {
      boards: {
        b1: { uuid: 'b1', title: 'Board1', zIndex: 1 },
        b2: { uuid: 'b2', title: 'ArchiveBoard', zIndex: 2 },
      },
      schematics: {
        s1: { uuid: 's1', name: 'Schematic1', board: 'b1' },
        s2: { uuid: 's2', name: 'Schematic2', board: 'b2' },
      },
      sheets: {
        sh1: { uuid: 'sh1', title: 'P1', schematic_uuid: 's1', zIndex: 1 },
        sh2: { uuid: 'sh2', title: 'P1', schematic_uuid: 's2', zIndex: 1 },
      },
      pcbs: {
        p_live: { uuid: 'p_live', title: 'PCB2', board: 'b1' },
        p_dead: { uuid: 'p_dead', title: 'PCB2', board: 'b2' },
        p_orphan_dead: { uuid: 'p_orphan_dead', title: 'OldArc', board: '' },
      },
    },
  }));
  await write(dir, 'sch/Schematic1/P1.esch2', docHead('SCH_PAGE', 'sh1'));
  await write(dir, 'sch/Schematic1/Schematic1.ecfg', docHead('SCH', 's1'));
  await write(dir, 'sch/Schematic2/P1.esch2', [
    docHead('SCH_PAGE', 'sh2'),
    record('DELETE_DOC', 'DELETE_DOC', { isDelete: true }),
  ].join('\n'));
  await write(dir, 'sch/Schematic2/Schematic2.ecfg', [
    docHead('SCH', 's2'),
    record('DELETE_DOC', 'DELETE_DOC', { isDelete: true }),
  ].join('\n'));
  await write(dir, 'pcb/PCB2.epcb2', [
    docHead('PCB', 'p_dead'),
    record('DELETE_DOC', 'DELETE_DOC', { isDelete: true }),
  ].join('\n'));
  await write(dir, 'pcb/PCB2_1.epcb2', docHead('PCB', 'p_live'));
  await write(dir, 'pcb/OldArc.epcb2', [
    docHead('PCB', 'p_orphan_dead'),
    record('DELETE_DOC', 'DELETE_DOC', { isDelete: true }),
  ].join('\n'));

  const tree = await readEprj3Tree(dir);
  assert.equal(tree.boards.length, 1);
  assert.equal(tree.boards[0].title, 'Board1');
  assert.deepEqual(tree.boards[0].schematics.map(s => s.name), ['Schematic1']);
  assert.deepEqual(tree.boards[0].pcbs.map(p => [p.title, p.relPath]), [['PCB2_1', 'pcb/PCB2_1.epcb2']]);
  assert.deepEqual(tree.orphanPcbs, []);
  assert.deepEqual(tree.orphanSchematics, []);
});
