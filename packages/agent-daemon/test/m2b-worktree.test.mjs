import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  collectEdaMetrics,
  createWorktree,
  listWorktrees,
  mergeWorktree,
  removeWorktree,
  resolveWorktreeDir,
  scoreWorktree,
  worktreeSlug,
} from '../dist/tools/worktreeService.js';
import {
  createCheckpoint,
  initProjectGit,
  resolveWorktreesRoot,
} from '../dist/tools/eprj3WorkspaceService.js';

const exec = promisify(execFile);

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-m2b-wt-'));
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

function pcb({ x = 10, vias = 1, traces = 1 } = {}) {
  const lines = [
    docHead('PCB', 'pcb1'),
    record('COMPONENT', 'u1', { x, y: 50, angle: 0, layerId: 1 }),
    record('ATTR', 'a1', { key: 'Designator', value: 'U1', parentId: 'u1' }),
    record('BOARD_OUTLINE', 'o1', { startX: 0, startY: 0, endX: 100, endY: 60 }),
  ];
  for (let index = 0; index < vias; index++) {
    lines.push(record('VIA', 'via' + (index + 1), { netName: 'GND', centerX: 40 + index, centerY: 60 }));
  }
  for (let index = 0; index < traces; index++) {
    lines.push(record('LINE', 'trace' + (index + 1), { netName: 'VCC', layerId: 1, startX: 5, endX: 25 }));
  }
  return lines.join('\n') + '\n';
}

const sch = docHead('SCH_PAGE', 'p1') + '\n'
  + record('COMPONENT', 'r1', { x: 1, y: 2, angle: 0 }) + '\n';

const INDEX = JSON.stringify({
  name: 'Board',
  profile: {
    boards: { b1: { title: 'B1', zIndex: 1 } },
    schematics: { s1: { name: 'Main', board: 'b1' } },
    sheets: { p1: { schematic_uuid: 's1', title: 'P1', zIndex: 1 } },
    pcbs: { pcb1: { board: 'b1', title: 'Board' } },
    panels: {},
  },
});

async function project(root) {
  const dir = path.join(root, 'client', 'projects', 'board.eprj3');
  await write(dir, 'board.eprj3', INDEX);
  await write(dir, 'sch/Main/P1.esch2', sch);
  await write(dir, 'pcb/Board.epcb2', pcb());
  return dir;
}

test('metrics count components, nets, traces, vias and the board outline', () => {
  const metrics = collectEdaMetrics(pcb());
  assert.equal(metrics.components, 1);
  assert.equal(metrics.vias, 1);
  assert.equal(metrics.traces, 1);
  assert.equal(metrics.nets, 2);
  assert.equal(metrics.boardOutlines, 1);
  assert.deepEqual(metrics.boardSize, { width: 100, height: 60 });
  // No recognizable ratsnest record type: unknown, never a fake zero.
  assert.equal(metrics.ratsnest, null);
});

test('slugs stay ASCII and safe', () => {
  assert.equal(worktreeSlug('cand-a'), 'cand-a');
  assert.match(worktreeSlug('候选一'), /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  assert.match(worktreeSlug('../escape'), /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
});

test('worktrees live outside the project, are listed, guarded and removed', async t => {
  const root = await tempDir(t);
  const dir = await project(root);
  const piAgentDir = path.join(root, 'daemon', 'pi-home');
  const initial = await initProjectGit(dir, 'init');

  const created = await createWorktree(piAgentDir, dir, { name: 'cand-a' });
  assert.equal(created.created, true);
  assert.equal(created.worktree.name, 'cand-a');
  assert.equal(created.worktree.branch, 'wt/cand-a');
  assert.equal(created.worktree.dirty, false);
  assert.equal(created.worktree.ahead, 0);
  assert.equal(created.worktree.behind, 0);

  const worktreesRoot = resolveWorktreesRoot(piAgentDir, dir);
  assert.ok(path.relative(path.dirname(dir), worktreesRoot).startsWith('..' + path.sep));
  assert.equal(path.dirname(created.worktree.path), worktreesRoot);

  const list = await listWorktrees(piAgentDir, dir);
  assert.equal(list.isGit, true);
  assert.equal(list.baseBranch, initial.branch);
  assert.deepEqual(list.worktrees.map(item => item.name), ['cand-a']);

  // Path guards: traversal, unregistered names and stray directories are refused.
  await assert.rejects(resolveWorktreeDir(piAgentDir, dir, '../escape'), TypeError);
  await assert.rejects(resolveWorktreeDir(piAgentDir, dir, 'not-registered'), TypeError);
  await fs.mkdir(path.join(worktreesRoot, 'ghost'), { recursive: true });
  await assert.rejects(resolveWorktreeDir(piAgentDir, dir, 'ghost'), TypeError);
  const resolved = await resolveWorktreeDir(piAgentDir, dir, 'cand-a');
  assert.equal(path.basename(resolved.path), 'cand-a');

  await assert.rejects(createWorktree(piAgentDir, dir, { name: 'cand-a' }), TypeError);

  const removed = await removeWorktree(piAgentDir, dir, { name: 'cand-a' });
  assert.equal(removed.removed, true);
  assert.deepEqual((await listWorktrees(piAgentDir, dir)).worktrees, []);
});

test('merging a candidate creates a merge commit, refuses a dirty tree and aborts conflicts', async t => {
  const root = await tempDir(t);
  const dir = await project(root);
  const piAgentDir = path.join(root, 'daemon', 'pi-home');
  await initProjectGit(dir, 'init');

  const first = await createWorktree(piAgentDir, dir, { name: 'cand-a' });
  await write(first.worktree.path, 'pcb/Board.epcb2', pcb({ vias: 2 }));
  await createCheckpoint(first.worktree.path, { includeSessionDigest: false, message: 'cand a' });

  // A dirty main branch is refused before anything is touched.
  await write(dir, 'pcb/Board.epcb2', pcb({ x: 99 }));
  await assert.rejects(mergeWorktree(piAgentDir, dir, { name: 'cand-a' }), TypeError);
  await git(dir, 'checkout', '--', 'pcb/Board.epcb2');

  const merged = await mergeWorktree(piAgentDir, dir, { name: 'cand-a' });
  assert.equal(merged.merged, true);
  assert.equal(merged.alreadyUpToDate, false);
  assert.match(merged.mergeCommit, /^[a-f\d]{40,64}$/);
  assert.equal(await git(dir, 'log', '-1', '--format=%s'), 'merge: 选优合并 cand-a');
  assert.equal(await git(dir, 'rev-list', '--count', 'HEAD'), '3');
  assert.ok((await fs.readFile(path.join(dir, 'pcb/Board.epcb2'), 'utf8')).includes('via2'));
  assert.ok(merged.files.some(file => file.relPath === 'pcb/Board.epcb2'));
  assert.ok(merged.summary.added >= 1);

  // Two candidates editing the same component collide: the merge is aborted.
  const second = await createWorktree(piAgentDir, dir, { name: 'cand-b' });
  await write(second.worktree.path, 'pcb/Board.epcb2', pcb({ x: 20 }));
  await createCheckpoint(second.worktree.path, { includeSessionDigest: false, message: 'cand b' });
  const third = await createWorktree(piAgentDir, dir, { name: 'cand-c' });
  await write(third.worktree.path, 'pcb/Board.epcb2', pcb({ x: 30 }));
  await createCheckpoint(third.worktree.path, { includeSessionDigest: false, message: 'cand c' });

  const headBefore = await git(dir, 'rev-parse', 'HEAD');
  assert.equal((await mergeWorktree(piAgentDir, dir, { name: 'cand-b' })).merged, true);
  const headAfterB = await git(dir, 'rev-parse', 'HEAD');
  assert.notEqual(headAfterB, headBefore);

  const conflict = await mergeWorktree(piAgentDir, dir, { name: 'cand-c' });
  assert.equal(conflict.merged, false);
  assert.ok(conflict.conflicts.includes('pcb/Board.epcb2'));
  assert.equal(await git(dir, 'rev-parse', 'HEAD'), headAfterB);
  assert.equal(await git(dir, 'status', '--porcelain'), '');
  assert.equal(await git(dir, 'diff', '--name-only', '--diff-filter=U'), '');
});

test('score card compares a candidate with the main branch without the EDA client', async t => {
  const root = await tempDir(t);
  const dir = await project(root);
  const piAgentDir = path.join(root, 'daemon', 'pi-home');
  const initial = await initProjectGit(dir, 'init');

  const created = await createWorktree(piAgentDir, dir, { name: 'cand-a' });
  await write(created.worktree.path, 'pcb/Board.epcb2', pcb({ vias: 3, traces: 2 }));
  await createCheckpoint(created.worktree.path, { includeSessionDigest: false, message: 'cand a' });

  const score = await scoreWorktree(piAgentDir, dir, { name: 'cand-a' });
  assert.equal(score.baseBranch, initial.branch);
  assert.equal(score.branch, 'wt/cand-a');
  assert.deepEqual(score.drawings, { worktree: 2, base: 2 });
  assert.equal(score.base.vias, 1);
  assert.equal(score.worktree.vias, 3);
  assert.equal(score.delta.vias, 2);
  assert.equal(score.delta.traces, 1);
  assert.equal(score.delta.ratsnest, null);
  assert.equal(score.worktree.ratsnest, null);
  assert.ok(score.diff.added >= 3);
  assert.ok(score.diff.changedFiles.some(file => file.relPath === 'pcb/Board.epcb2'));
  assert.equal(score.drc.available, false);
  assert.match(score.drc.reason, /DRC/);
});
